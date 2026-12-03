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

// Paths are held across CreateProcessW and the resume decision. Only the target's
// stdio handles cross the process boundary.
struct ExactPath {
  std::wstring path;
  FILE_ID_INFO id{};
  bool directory = false;
  std::vector<HANDLE> handles;
  ExactPath() = default;
  ExactPath(const ExactPath&) = delete;
  ExactPath& operator=(const ExactPath&) = delete;
  ~ExactPath() { for (const HANDLE handle : handles) CloseHandle(handle); }

  bool matches(HANDLE handle, bool isDirectory) const {
    FILE_ID_INFO measured{};
    FILE_ATTRIBUTE_TAG_INFO tag{};
    return GetFileInformationByHandleEx(handle, FileIdInfo, &measured, sizeof(measured)) &&
        GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof(tag)) &&
        !(tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
        (bool(tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == isDirectory) &&
        measured.VolumeSerialNumber == id.VolumeSerialNumber &&
        memcmp(measured.FileId.Identifier, id.FileId.Identifier, sizeof(id.FileId.Identifier)) == 0;
  }

  bool read(ExactReader& reader, bool isDirectory) {
    directory = isDirectory;
    if (!reader.wide(path) || !reader.read(id.VolumeSerialNumber) || !reader.read(id.FileId) ||
        path.size() < 3 || path[1] != L':' || path[2] != L'\\' ||
        path.find(L':', 2) != std::wstring::npos || path.find(L'/') != std::wstring::npos) return false;
    // Keep the directory chain open without delete sharing. Reject reparse points at every component.
    for (size_t end = 3; end <= path.size();) {
      const bool leaf = end == path.size();
      const bool leafFile = leaf && !directory;
      ExactHandle handle{CreateFileW(path.substr(0, end).c_str(), FILE_READ_ATTRIBUTES,
          FILE_SHARE_READ | (leafFile ? 0 : FILE_SHARE_WRITE), nullptr, OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
      FILE_ATTRIBUTE_TAG_INFO tag{};
      if (handle.value == INVALID_HANDLE_VALUE ||
          !GetFileInformationByHandleEx(handle.value, FileAttributeTagInfo, &tag, sizeof(tag)) ||
          (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
          (leaf ? !matches(handle.value, directory) : !(tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY))) return false;
      handles.push_back(handle.value);
      handle.value = nullptr;
      if (leaf) break;
      const size_t next = path.find(L'\\', end == 3 ? end : end + 1);
      end = next == std::wstring::npos ? path.size() : next;
      if (end == 3) return false;
    }
    return !handles.empty();
  }

  bool verify() const {
    ExactHandle current{CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | (directory ? FILE_SHARE_WRITE : 0), nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    return current.value != INVALID_HANDLE_VALUE && matches(current.value, directory);
  }
};

struct ExactLaunch {
  ExactPath image, cwd;
  std::vector<std::unique_ptr<ExactPath>> scripts;
  std::wstring command, environment, directory;
  bool read(ExactReader& reader) {
    DWORD count = 0;
    if (!image.read(reader, false) || !cwd.read(reader, true) ||
        !reader.read(count) || count > 64) return false;
    for (DWORD i = 0; i < count; i++) {
      auto script = std::make_unique<ExactPath>();
      if (!script->read(reader, false)) return false;
      scripts.push_back(std::move(script));
    }
    directory = cwd.path;
    return reader.wide(command) && reader.wide(environment, true) && reader.done();
  }
  const std::wstring& application() const { return image.path; }
  bool verify() const {
    if (!image.verify() || !cwd.verify()) return false;
    for (const auto& script : scripts) if (!script->verify()) return false;
    return true;
  }
  bool targetMatches(HANDLE target) const {
    wchar_t loaded[32768];
    wchar_t held[32768];
    DWORD units = _countof(loaded);
    const DWORD length = GetFinalPathNameByHandleW(image.handles.back(), held, _countof(held), VOLUME_NAME_NT);
    if (!length || length >= _countof(held) ||
        !QueryFullProcessImageNameW(target, PROCESS_NAME_NATIVE, loaded, &units) ||
        !units || units >= _countof(loaded)) return false;
#ifdef AVE_TEST_POLICY_READER
    if (policyFixtureFault(L"native name mismatch")) loaded[0] = L'!';
#endif
    return CompareStringOrdinal(loaded, units, held, length, TRUE) == CSTR_EQUAL;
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
