// This mode uses the inherited pipes for owner (stdin), target stdin (3),
// verdict (4), and create/resume control (5). The target inherits only stdio.
namespace {
constexpr DWORD kExactCreate = 0x31435641; // AVC1
constexpr DWORD kExactResume = 0x31525641; // AVR1
constexpr DWORD kExactReport = 0x31585641; // AVX1
constexpr DWORD kExactBytes = 8 * 1024 * 1024;
constexpr DWORD kExactStartupMs = 10000;

struct ExactHandle {
  HANDLE value = nullptr;
  ~ExactHandle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};

struct ExactRecord {
  DWORD kind;
  DWORD status;
  DWORD pid;
  DWORD exitCode;
};

enum ExactStatus : DWORD { ExactReady = 1, ExactSuspended = 2, ExactStarted = 3, ExactEmpty = 4, ExactUnconfirmed = 5 };

bool exactReport(HANDLE pipe, ExactStatus status, DWORD pid = 0, DWORD code = 0) {
  ExactRecord reply{kExactReport, status, pid, code};
  return holdTransfer(pipe, true, &reply, sizeof(reply));
}

bool readExactControl(HANDLE owner, HANDLE pipe, void* buffer, DWORD size, ULONGLONG deadline) {
  auto* cursor = static_cast<char*>(buffer);
  while (size) {
    DWORD available = 0;
    if (GetTickCount64() >= deadline || !isPipeOpenAndEmpty(owner) ||
        !PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) return false;
    if (!available) {
      Sleep(5);
      continue;
    }
    DWORD received = 0;
    if (!ReadFile(pipe, cursor, available < size ? available : size, &received, nullptr) || !received) return false;
    cursor += received;
    size -= received;
  }
  return true;
}

class ExactReader {
  const unsigned char* cursor_;
  size_t remaining_;
public:
  explicit ExactReader(const std::vector<unsigned char>& body) : cursor_(body.data()), remaining_(body.size()) {}
  bool done() const { return remaining_ == 0; }
  bool bytes(void* result, size_t size) {
    if (size > remaining_) return false;
    memcpy(result, cursor_, size);
    cursor_ += size;
    remaining_ -= size;
    return true;
  }
  template <typename T> bool read(T& result) { return bytes(&result, sizeof(result)); }
  bool wide(std::wstring& result, bool hasNul = false) {
    DWORD units = 0;
    if (!read(units) || units == 0 || units > 32767 || units > remaining_ / sizeof(wchar_t)) return false;
    result.resize(units);
    if (!bytes(result.data(), units * sizeof(wchar_t))) return false;
    if (!hasNul) return result.find(L'\0') == std::wstring::npos;
    return result.size() >= 2 && result.find(std::wstring(2, L'\0')) == result.size() - 2;
  }
};

struct ExactObject {
  ExactHandle handle;
  FILE_ID_INFO id{};
  FILE_ATTRIBUTE_TAG_INFO tag{};
  std::wstring native, guidPath;
  std::vector<unsigned char> security;
};

struct ExactLocation {
  DWORD object = 0;
  DWORD parent = 0;
  std::wstring leaf;
};

bool sameExactId(const FILE_ID_INFO& left, const FILE_ID_INFO& right) {
  return left.VolumeSerialNumber == right.VolumeSerialNumber &&
      memcmp(left.FileId.Identifier, right.FileId.Identifier, sizeof(left.FileId.Identifier)) == 0;
}

bool exactPathEquals(const std::wstring& left, const std::wstring& right) {
  return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1, TRUE) == CSTR_EQUAL;
}

bool exactFileName(HANDLE file, DWORD format, const std::wstring& expected) {
  wchar_t name[32768];
  DWORD units = GetFinalPathNameByHandleW(file, name, _countof(name), format);
  return units > 0 && units < _countof(name) && exactPathEquals(std::wstring(name, units), expected);
}

bool exactIdentity(HANDLE file, const ExactObject& object) {
  FILE_ID_INFO id{};
  FILE_ATTRIBUTE_TAG_INFO tag{};
  return GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id)) && sameExactId(id, object.id) &&
      GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tag, sizeof(tag)) && tag.ReparseTag == 0 &&
      tag.FileAttributes == object.tag.FileAttributes && !(tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT);
}

bool exactSecurity(HANDLE file, const ExactObject& object) {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  constexpr DWORD flags = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
  if (GetSecurityInfo(file, SE_FILE_OBJECT, flags, nullptr, nullptr, nullptr, nullptr, &descriptor) != ERROR_SUCCESS) return false;
  const bool same = descriptor && IsValidSecurityDescriptor(descriptor) &&
      GetSecurityDescriptorLength(descriptor) == object.security.size() &&
      memcmp(descriptor, object.security.data(), object.security.size()) == 0;
  if (descriptor) LocalFree(descriptor);
  return same;
}

bool exactObserve(const ExactObject& object) {
  return exactIdentity(object.handle.value, object) && exactSecurity(object.handle.value, object) &&
      exactFileName(object.handle.value, VOLUME_NAME_NT, object.native) &&
      exactFileName(object.handle.value, VOLUME_NAME_GUID, object.guidPath);
}

bool exactReadObject(ExactReader& data, HANDLE source, ExactObject& object) {
  ULONGLONG handle = 0;
  DWORD size = 0;
  if (!data.read(handle) || handle == 0 || handle > MAXULONG_PTR ||
      !data.read(object.id) || !data.read(object.tag) ||
      !data.wide(object.native) || !data.wide(object.guidPath) ||
      !data.read(size) || size < SECURITY_DESCRIPTOR_MIN_LENGTH || size > 128 * 1024) return false;
  object.security.resize(size);
  return data.bytes(object.security.data(), size) &&
      DuplicateHandle(source, reinterpret_cast<HANDLE>(static_cast<ULONG_PTR>(handle)), GetCurrentProcess(),
                      &object.handle.value, 0, FALSE, DUPLICATE_SAME_ACCESS);
}

using RelativeOpen = NTSTATUS (NTAPI *)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, ULONG, ULONG);

NTSTATUS exactRelativeOpen(HANDLE parent, const std::wstring& leaf, HANDLE* file) {
  if (leaf.empty() || leaf.size() > 255 || leaf == L"." || leaf == L".." ||
      leaf.find_first_of(L"\\/:\r\n") != std::wstring::npos) return static_cast<NTSTATUS>(0xc000000d);
  auto module = GetModuleHandleW(L"ntdll.dll");
  const auto address = GetProcAddress(module, "NtOpenFile");
  RelativeOpen open = nullptr;
  static_assert(sizeof(open) == sizeof(address));
  memcpy(&open, &address, sizeof(open));
  if (!open) return static_cast<NTSTATUS>(0xc0000002);
  const auto units = static_cast<USHORT>(leaf.size() * sizeof(wchar_t));
  UNICODE_STRING name{units, units, const_cast<PWSTR>(leaf.data())};
  OBJECT_ATTRIBUTES attributes{sizeof(attributes), parent, &name, OBJ_CASE_INSENSITIVE, nullptr, nullptr};
  IO_STATUS_BLOCK status{};
  constexpr ULONG openReparsePoint = 0x00200000;
  constexpr ULONG synchronous = 0x00000020;
  return open(file, FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE, &attributes, &status,
              FILE_SHARE_READ, openReparsePoint | synchronous);
}

bool exactReopen(const ExactObject& parent, const ExactObject& object, const std::wstring& leaf) {
  ExactHandle opened;
  return exactRelativeOpen(parent.handle.value, leaf, &opened.value) == 0 &&
      exactIdentity(opened.value, object) && exactSecurity(opened.value, object) &&
      exactFileName(opened.value, VOLUME_NAME_NT, object.native);
}

struct ExactVacancy {
  DWORD parent = 0;
  std::wstring leaf;
};

struct ExactLaunch {
  ExactHandle source;
  std::vector<ExactObject> objects;
  std::vector<ExactVacancy> vacant;
  ExactLocation image, cwd;
  std::wstring command, environment, directory;

  bool location(ExactReader& data, ExactLocation& place) const {
    return data.read(place.object) && data.read(place.parent) && data.wide(place.leaf) &&
        place.object < objects.size() && place.parent < objects.size();
  }

  bool read(ExactReader& data) {
    DWORD pid = 0, count = 0;
    ULONGLONG created = 0;
    if (!data.read(pid) || !data.read(created) || !data.read(count) || count < 3 || count > 8192) return false;
    source.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_DUP_HANDLE | SYNCHRONIZE, FALSE, pid);
    FILETIME creation{}, exit{}, kernel{}, user{};
    if (!source.value || !GetProcessTimes(source.value, &creation, &exit, &kernel, &user) ||
        ((static_cast<ULONGLONG>(creation.dwHighDateTime) << 32) | creation.dwLowDateTime) != created) return false;
    objects.resize(count);
    for (auto& object : objects) if (!exactReadObject(data, source.value, object)) return false;
    if (!location(data, image) || !location(data, cwd) || !data.read(count) || count > 64) return false;
    vacant.resize(count);
    for (auto& entry : vacant) {
      if (!data.read(entry.parent) || entry.parent >= objects.size() || !data.wide(entry.leaf)) return false;
    }
    return data.wide(command) && data.wide(environment, true) && data.wide(directory) &&
        absolutePath(directory.c_str()) && data.done() &&
        !(objects[image.object].tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
        (objects[cwd.object].tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY);
  }

  std::wstring application() const { return L"\\\\.\\GLOBALROOT" + objects[image.object].native; }

  bool verify() const {
    if (WaitForSingleObject(source.value, 0) != WAIT_TIMEOUT) return false;
    for (const auto& object : objects) if (!exactObserve(object)) return false;
    for (const auto& empty : vacant) {
      ExactHandle unexpected;
      const auto status = static_cast<ULONG>(exactRelativeOpen(objects[empty.parent].handle.value, empty.leaf, &unexpected.value));
      if (status != 0xc0000034 && status != 0xc000003a) return false;
    }
    if (!exactReopen(objects[image.parent], objects[image.object], image.leaf) ||
        !exactReopen(objects[cwd.parent], objects[cwd.object], cwd.leaf)) return false;
    const std::wstring imagePath = application();
    const DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;
    ExactHandle executable{CreateFileW(imagePath.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING, flags, nullptr)};
    ExactHandle working{CreateFileW(directory.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING, flags, nullptr)};
    return exactIdentity(executable.value, objects[image.object]) && exactIdentity(working.value, objects[cwd.object]);
  }

  bool targetMatches(HANDLE target) const {
    wchar_t name[32768];
    DWORD units = _countof(name);
    const auto& object = objects[image.object];
    if (!QueryFullProcessImageNameW(target, PROCESS_NAME_NATIVE, name, &units) ||
        units == 0 || units >= _countof(name)) return false;
#ifdef AVE_TEST_POLICY_READER
    if (policyFixtureFault(L"native name mismatch")) name[0] = L'!';
#endif
    return exactPathEquals(std::wstring(name, units), object.native) &&
        exactReopen(objects[image.parent], object, image.leaf);
  }
};

int launchExactImage() {
  const HANDLE owner = GetStdHandle(STD_INPUT_HANDLE);
  const HANDLE targetInput = inheritedHandle(3);
  const HANDLE report = inheritedHandle(4);
  const HANDLE control = inheritedHandle(5);
  if (!isPipeOpenAndEmpty(owner) || !isPipeOpenAndEmpty(control) ||
      GetFileType(report) != FILE_TYPE_PIPE || GetFileType(targetInput) != FILE_TYPE_PIPE) return 125;
  auto failed = [&]() { exactReport(report, ExactEmpty, 0, 125); return 125; };
  const ULONGLONG deadline = GetTickCount64() + kExactStartupMs;
  if (!exactReport(report, ExactReady)) return 125;
  DWORD frame[2]{};
  if (!readExactControl(owner, control, frame, sizeof(frame), deadline) ||
      frame[0] != kExactCreate || frame[1] == 0 || frame[1] > kExactBytes) return failed();
  std::vector<unsigned char> body(frame[1]);
  if (!readExactControl(owner, control, body.data(), frame[1], deadline) || !isPipeOpenAndEmpty(control)) return failed();
  ExactReader reader(body);
  ExactLaunch launch;
  if (!launch.read(reader)) return failed();

  ExactHandle job{CreateJobObjectW(nullptr, nullptr)};
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return failed();
  ExactHandle input, output, error;
  if (!DuplicateHandle(GetCurrentProcess(), targetInput, GetCurrentProcess(), &input.value, 0, TRUE, DUPLICATE_SAME_ACCESS) ||
      !duplicateOutput(STD_OUTPUT_HANDLE, &output.value) || !duplicateOutput(STD_ERROR_HANDLE, &error.value)) return failed();
  HANDLE inherited[]{input.value, output.value, error.value};
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
  std::vector<unsigned char> storage(bytes);
  auto* attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  if (!InitializeProcThreadAttributeList(attributes, 2, 0, &bytes)) return failed();
  struct ExactAttributes {
    LPPROC_THREAD_ATTRIBUTE_LIST value;
    ~ExactAttributes() { DeleteProcThreadAttributeList(value); }
  } attributeOwner{attributes};
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                inherited, sizeof(inherited), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                &job.value, sizeof(job.value), nullptr, nullptr)) return failed();
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = input.value;
  startup.StartupInfo.hStdOutput = output.value;
  startup.StartupInfo.hStdError = error.value;
  startup.lpAttributeList = attributes;
  PROCESS_INFORMATION process{};
  const auto application = launch.application();
  if (!launch.verify() || !isPipeOpenAndEmpty(owner) || !isPipeOpenAndEmpty(control) || GetTickCount64() >= deadline ||
      !CreateProcessW(application.c_str(), launch.command.data(), nullptr, nullptr, TRUE,
                      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                      launch.environment.data(), launch.directory.c_str(), &startup.StartupInfo, &process)) return failed();
  ExactHandle child{process.hProcess}, thread{process.hThread};
  for (auto* handle : { &input.value, &output.value, &error.value }) {
    CloseHandle(*handle);
    *handle = nullptr;
  }
  CloseHandle(targetInput);

  DWORD code = 125;
  DWORD resume = 0;
  BOOL assigned = FALSE;
  if (IsProcessInJob(child.value, job.value, &assigned) && assigned &&
      launch.targetMatches(child.value) && exactReport(report, ExactSuspended, process.dwProcessId) &&
      readExactControl(owner, control, &resume, sizeof(resume), deadline) && resume == kExactResume &&
      launch.verify() && launch.targetMatches(child.value) && isPipeOpenAndEmpty(control) &&
      isPipeOpenAndEmpty(owner) && GetTickCount64() < deadline && ResumeThread(thread.value) == 1) {
    const bool announced = exactReport(report, ExactStarted, process.dwProcessId);
    ExactHandle ownerWatch{CreateThread(nullptr, 0, watchOwner, owner, 0, nullptr)};
    if (ownerWatch.value && announced) {
      const HANDLE waits[]{child.value, ownerWatch.value};
      const DWORD result = WaitForMultipleObjects(_countof(waits), waits, FALSE, INFINITE);
      if (result == WAIT_OBJECT_0) {
        if (!GetExitCodeProcess(child.value, &code)) code = 125;
      } else if (result == WAIT_OBJECT_0 + 1) code = 130;
    }
  }
  const bool cleaned = emptyJob(job.value, false) != JobCleanup::Failed &&
      WaitForSingleObject(child.value, 5000) == WAIT_OBJECT_0;
#ifdef AVE_TEST_POLICY_READER
  // Exercise host quarantine after real teardown without leaving a fixture process alive.
  if (policyFixtureFault(L"unconfirmed exact exit")) {
    exactReport(report, ExactUnconfirmed, process.dwProcessId, 125);
    return 125;
  }
#endif
  exactReport(report, cleaned ? ExactEmpty : ExactUnconfirmed, process.dwProcessId, cleaned ? code : 125);
  return static_cast<int>(cleaned ? code : 125);
}
}
