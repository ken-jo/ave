import { isOwnerOnlyDacl, isWindowsPrivateSystemRule, mapWindowsGenericRights, WINDOWS_ADMINISTRATORS_SID, WINDOWS_FILE_ALL_ACCESS, WINDOWS_FILE_GENERIC_MAPPING, windowsGrantingRules, windowsOwnerRules, type WindowsDaclFacts } from "./windows-path-facts.js";

// FILE_GENERIC_READ | FILE_GENERIC_EXECUTE (including SYNCHRONIZE), with no mutating rights.
export const WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS = 0x1200a9;

/**
 * A foreign root entry Ave accepts (with a diagnostic): an allow of read-only rights that applies to the root alone. Traversal into the
 * home may be shared; an inheritable entry (OI or CI) of any rights flows into every unprotected child (workspace, logs, plugin data),
 * so it is an extra principal. All mutating rights remain exclusive to the owner.
 */
export function isWindowsHomeRootForeignTraversal(rule: { accessControlType: number; fileSystemRights: number; inheritanceFlags: number }): boolean {
  return rule.accessControlType === 0 && rule.inheritanceFlags === 0
    && (mapWindowsGenericRights(rule.fileSystemRights) & ~WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS) === 0;
}

/** Besides the user, the principals that may write to the workspace: SYSTEM and Administrators (lead decision 2026-11-02). */
export const WINDOWS_WORKSPACE_TRUSTED_WRITERS: ReadonlySet<string> = new Set(["S-1-5-18", WINDOWS_ADMINISTRATORS_SID]);

/**
 * The workspace is the cwd, the default workspace root and the in-project auto-write scope, so any other principal that can write to
 * it, through an explicit or an inherited allow, is an extra principal there. A foreign read-only allow is reported, not refused.
 */
export function isWindowsWorkspaceForeignWriter(rule: { sid: string; accessControlType: number; fileSystemRights: number }, userSid: string): boolean {
  return rule.sid !== userSid && !WINDOWS_WORKSPACE_TRUSTED_WRITERS.has(rule.sid) && rule.accessControlType === 0
    && (mapWindowsGenericRights(rule.fileSystemRights) & ~WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS) !== 0;
}

export function isWindowsHomeRootSafe(facts: WindowsDaclFacts): boolean {
  if (!facts.dacl?.protected) return false;
  // Deny entries (a sandbox account's FILE_DELETE_CHILD deny among them) remove rights and never grant any.
  const rules = windowsGrantingRules(windowsOwnerRules(facts.dacl));
  const privateRules = rules.filter(rule => rule.sid === facts.currentUserSid || isWindowsPrivateSystemRule(rule));
  return isOwnerOnlyDacl({ ownerSid: facts.dacl.owner, elevated: facts.elevated, rules: privateRules }, facts.currentUserSid)
    && rules.every(rule => privateRules.includes(rule) || isWindowsHomeRootForeignTraversal(rule));
}

/** Host-managed executables (uv, Python installs, venvs, the uv cache). A protected boundary that Repair never copies into: a
 * nonconforming one is set aside and created empty, and its contents are rebuilt on demand. Defined here, beside the Repair source
 * that reads it, and re-exported by ave-home.ts. */
export const AVE_HOME_RUNTIME_DIRECTORY = "runtime";

/** Names the Repair copy and the commit read; ave-home.ts re-exports the first two under their `config/` names. */
export const AVE_HOME_TRUST_MANIFEST_NAME = ".ave-trust-manifest.json";
export const AVE_HOME_CONFIGURATION_SOURCES_NAME = ".ave-config-sources.json";
/** The diagnostic prefix of a commit that found user files in an uncommitted `config/`: the home is refused for recovery. */
export const AVE_HOME_CONFIGURATION_RECOVERY = "Configuration requires recovery";

export const WINDOWS_HOME_BOUNDARY_SOURCE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
public static class HomeDirectoryDacl {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern uint GetSecurityInfo(SafeFileHandle handle, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("kernel32.dll")]
  private static extern IntPtr LocalFree(IntPtr memory);
  private const string RepairMarker = ".ave-repair-created";
  private const string NoticeMarker = ".ave-repair-notice-pending";
  private const string ConfigurationMarker = ".ave-config-migrated";
  public static readonly System.Collections.Generic.List<string> CleanupWarnings = new System.Collections.Generic.List<string>();
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out long attributes, uint size);
  [StructLayout(LayoutKind.Sequential)]
  private struct FileInformation {
    public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);
  private static FileInformation FileIdentity(SafeFileHandle handle) {
    FileInformation information;
    if (!GetFileInformationByHandle(handle, out information)) throw new Win32Exception(Marshal.GetLastWin32Error(), "File identity is unavailable");
    return information;
  }
  public static string Identity(SafeFileHandle handle) {
    FileIdInformation id;
    if (!GetFileInformationByHandleEx(handle, 18, out id, 24) || id.File == Guid.Empty)
      throw new InvalidOperationException("Home identity is unverified");
    var bytes = id.File.ToByteArray();
    Array.Reverse(bytes); // Match the path facts helper's numeric file ID spelling.
    return "0x" + id.Volume.ToString("x16") + ":0x" + BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct FileIdInformation { public ulong Volume; public Guid File; }
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FileIdInformation information, uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint QueryDosDevice(string name, [Out] char[] target, int length);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, [Out] char[] name, uint length, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle, IntPtr volumeName, uint nameLength, IntPtr serial, IntPtr maxComponent, out uint flags, IntPtr filesystem, uint filesystemLength);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool GetUserProfileDirectory(IntPtr token, [Out] char[] path, ref uint length);
  private static string DriveDevice(string drive) {
    var chars = new char[32768];
    if (QueryDosDevice(drive, chars, chars.Length) == 0) throw new InvalidOperationException("Home volume mapping is unverified");
    return new string(chars, 0, Array.IndexOf(chars, (char)0));
  }
  private static void VerifyVolume(SafeFileHandle volume, string drive, string device) {
    var name = new char[512];
    uint length = GetFinalPathNameByHandle(volume, name, (uint)name.Length, 10u);
    uint flags;
    if (length == 0 || length >= name.Length || new string(name, 0, (int)length).TrimEnd((char)92) != device ||
        DriveDevice(drive) != device || !GetVolumeInformationByHandleW(volume, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, out flags, IntPtr.Zero, 0) ||
        (flags & 8u) == 0) throw new InvalidOperationException("Home volume is unverified");
  }
  private static void RefuseAccountProfile(SafeFileHandle home, IntPtr token) {
    uint length = 32768;
    var path = new char[length];
    if (!GetUserProfileDirectory(token, path, ref length)) throw new InvalidOperationException("Account profile is unverified");
    string profile = new string(path, 0, Array.IndexOf(path, (char)0));
    if (profile.Length < 3 || profile[1] != ':') throw new InvalidOperationException("Account profile is unverified");
    // This handle requests attributes only. It is used to reject aliases of the profile itself.
    using (var profileHandle = CreateFile(profile, 0x80u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero)) {
      if (profileHandle.IsInvalid) throw new InvalidOperationException("Account profile is unverified");
      if (Identity(profileHandle) == Identity(home)) throw new InvalidOperationException("Home cannot be the account profile directory");
    }
  }
  public static SafeFileHandle OpenBootHome(string path, WindowsIdentity identity, out int removed) {
    const uint readAccess = 0x001200a0u; // SYNCHRONIZE, READ_CONTROL, FILE_READ_ATTRIBUTES, FILE_TRAVERSE
    if (path.Length < 4 || !((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) ||
        path[1] != ':' || path[2] != (char)92 || path.IndexOf(':', 2) >= 0)
      throw new InvalidOperationException("Home must be a local directory below a drive root");
    string drive = path.Substring(0, 2);
    string device = DriveDevice(drive);
    if (!System.Text.RegularExpressions.Regex.IsMatch(device, @"^\\\\Device\\\\HarddiskVolume[0-9]+$"))
      throw new InvalidOperationException("Home volume mapping is unverified");
    string[] names = path.Substring(3).Split((char)92);
    var handles = new System.Collections.Generic.List<SafeFileHandle>();
    var ids = new System.Collections.Generic.List<string>();
    try {
      // Open the proved NT volume directly, then keep all ancestor handles without delete sharing.
      string volumePath = new string((char)92, 2) + "?" + (char)92 + "GLOBALROOT" + device + (char)92;
      var volume = CreateFile(volumePath, 0x001000a0u, 3u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero);
      handles.Add(volume);
      if (volume.IsInvalid) throw new InvalidOperationException("Home volume could not be opened");
      VerifyVolume(volume, drive, device);
      ids.Add(Identity(volume));
      SafeFileHandle home = null;
      for (int i = 0; i < names.Length; i++) {
        bool last = i == names.Length - 1;
        if (last) VerifyBootPath(handles, ids, drive, device);
        var parent = handles[handles.Count - 1];
        home = OpenRelative(parent, names[i], identity.User, 1u, true, true, last, true, 3u, last ? readAccess : 0x001000a0u);
        if (last && home == null) {
          home = OpenRelative(parent, names[i], identity.User, 2u, true, true, true, true, 3u, readAccess);
        }
        if (home == null) throw new InvalidOperationException("Home ancestor could not be opened");
        handles.Add(home);
        ids.Add(Identity(home));
      }
      RefuseAccountProfile(home, identity.Token);
      var descriptor = ReadHomeDescriptor(home);
      bool system;
      var before = ForeignAllows(descriptor, identity.User, out system);
      removed = -2;
      if (before == null || before.Count > 0 || !system) {
        // Acquire WRITE_DAC only for a supported dirty root, through the retained parent.
        if (before == null && !LegacyRootRepairable(descriptor, identity.User)) {
          VerifyBootPath(handles, ids, drive, device);
          removed = -1;
          return DetachHome(handles);
        }
        using (var writable = OpenRelative(handles[handles.Count - 2], names[names.Length - 1], identity.User, 1u, true, true, true, false, 3u, readAccess | 0x40000u)) {
          if (writable == null || Identity(writable) != ids[ids.Count - 1]) throw new InvalidOperationException("Home repair identity changed");
          VerifyBootPath(handles, ids, drive, device);
          removed = RepairRoot(writable, identity.User);
        }
      }
      VerifyBootPath(handles, ids, drive, device);
      if (removed == -1) throw new InvalidOperationException("Home root repair protection is unverified");
      return DetachHome(handles);
    } finally {
      foreach (var handle in handles) handle.Dispose();
    }
  }
  private static SafeFileHandle DetachHome(System.Collections.Generic.List<SafeFileHandle> handles) {
    var home = handles[handles.Count - 1];
    handles.RemoveAt(handles.Count - 1);
    return home;
  }
  private static void VerifyBootPath(System.Collections.Generic.List<SafeFileHandle> handles, System.Collections.Generic.List<string> ids, string drive, string device) {
    VerifyVolume(handles[0], drive, device);
    for (int i = 0; i < handles.Count; i++) {
      if ((Attributes(handles[i]) & 0x410) != 0x10 || Identity(handles[i]) != ids[i])
        throw new InvalidOperationException("Home boundary identity changed");
    }
  }
  [DllImport("advapi32.dll")]
  private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("ntdll.dll")]
  private static extern uint RtlNtStatusToDosError(int status);
  private static byte[] ReadDescriptor(SafeFileHandle handle) {
    IntPtr owner, group, dacl, sacl, descriptor;
    uint result = GetSecurityInfo(handle, 1, 7, out owner, out group, out dacl, out sacl, out descriptor);
    if (result != 0) throw new Win32Exception((int)result);
    try {
      byte[] bytes = new byte[GetSecurityDescriptorLength(descriptor)];
      Marshal.Copy(descriptor, bytes, 0, bytes.Length);
      return bytes;
    } finally { LocalFree(descriptor); }
  }
  // The user's inheritable full control and SYSTEM's: the container backend runs as SYSTEM and must see a path to deny it.
  public static string PrivateDacl(SecurityIdentifier user) { return "D:P(A;OICI;FA;;;" + user.Value + ")(A;OICI;FA;;;SY)"; }
  private static readonly SecurityIdentifier SystemSid = new SecurityIdentifier("S-1-5-18");
  private static bool PrivateSystem(FileSystemAccessRule rule) {
    return rule.IdentityReference.Value == "S-1-5-18" && rule.AccessControlType == AccessControlType.Allow &&
      (int)rule.FileSystemRights == ${WINDOWS_FILE_ALL_ACCESS} && (int)rule.InheritanceFlags == 3 && (int)rule.PropagationFlags == 0 && !rule.IsInherited;
  }
  private static bool PrivateSystemAce(CommonAce ace) {
    return ace.SecurityIdentifier == SystemSid && ace.AceQualifier == AceQualifier.AccessAllowed && !ace.IsCallback &&
      ace.AccessMask == ${WINDOWS_FILE_ALL_ACCESS} && ace.AceFlags == (AceFlags.ObjectInherit | AceFlags.ContainerInherit);
  }
  private static bool GrantsSystem(RawAcl acl) {
    if (acl == null) return false;
    foreach (GenericAce entry in acl) { var ace = entry as CommonAce; if (ace != null && PrivateSystemAce(ace)) return true; }
    return false;
  }
  // A private directory written before SYSTEM was part of the private DACL gains SYSTEM's entry in place; its other entries stay.
  private static void AddSystem(SafeFileHandle handle, SecurityIdentifier user, bool elevated) {
    var raw = new RawSecurityDescriptor(ReadDescriptor(handle), 0);
    if (GrantsSystem(raw.DiscretionaryAcl)) return;
    var dacl = raw.DiscretionaryAcl;
    dacl.InsertAce(dacl.Count, new CommonAce(AceFlags.ObjectInherit | AceFlags.ContainerInherit, AceQualifier.AccessAllowed, ${WINDOWS_FILE_ALL_ACCESS}, SystemSid, false, null));
    var replacement = new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected | ControlFlags.SelfRelative |
      (raw.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited), null, null, null, dacl);
    byte[] bytes = new byte[replacement.BinaryLength];
    replacement.GetBinaryForm(bytes, 0);
    Check(NtSetSecurityObject(handle, 4u, bytes), "Private directory SYSTEM entry could not be added");
    if (!OwnerOnly(Read(handle), user, elevated) || !GrantsSystem(new RawSecurityDescriptor(ReadDescriptor(handle), 0).DiscretionaryAcl))
      throw new InvalidOperationException("Private directory SYSTEM entry protection is unverified");
  }
  // The legacy private root (see isLegacyPrivateRoot) gains SYSTEM's entry, and its sandbox HOME parent re-inherits it.
  // A root that already has both entries only re-inherits "homes", so an interrupted upgrade can finish on the next start.
  public static string UpgradeLegacyRoot(string path, SecurityIdentifier user, bool elevated) {
    using (var handle = OpenHome(path, user, false)) {
      var raw = new RawSecurityDescriptor(ReadDescriptor(handle), 0);
      var dacl = raw.DiscretionaryAcl;
      if ((raw.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 || raw.Owner == null ||
        (raw.Owner.Value != user.Value && !(elevated && raw.Owner.Value == "${WINDOWS_ADMINISTRATORS_SID}")) ||
        dacl == null || dacl.Count < 1 || dacl.Count > 2 || (dacl.Count == 1
          ? !PrivateGrant(dacl[0], user)
          : !((PrivateGrant(dacl[0], user) && PrivateGrant(dacl[1], SystemSid)) ||
              (PrivateGrant(dacl[0], SystemSid) && PrivateGrant(dacl[1], user))))) return "unchanged";
      if (dacl.Count == 1) AddSystem(handle, user, elevated);
      var homes = ReinheritChild(handle, "homes", user, elevated);
      if (homes == "protected-invalid") return "homes-invalid";
      if (homes == "left" || homes == "unavailable") throw new InvalidOperationException("Sandbox HOME parent inheritance could not be reset: " + homes);
      return "upgraded";
    }
  }
  private static bool PrivateGrant(GenericAce ace, SecurityIdentifier sid) {
    var common = ace as CommonAce;
    return common != null && common.AceQualifier == AceQualifier.AccessAllowed && !common.IsCallback && common.SecurityIdentifier.Value == sid.Value &&
      common.AccessMask == ${WINDOWS_FILE_ALL_ACCESS} && common.AceFlags == (AceFlags.ObjectInherit | AceFlags.ContainerInherit);
  }
  private static byte[] Descriptor(SecurityIdentifier user) {
    var security = new RawSecurityDescriptor("O:" + user.Value + PrivateDacl(user));
    byte[] bytes = new byte[security.BinaryLength];
    security.GetBinaryForm(bytes, 0);
    return bytes;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)]
  private struct ObjectAttributes { public uint Length; public IntPtr Root, Name; public uint Attributes; public IntPtr Descriptor, Quality; }
  [StructLayout(LayoutKind.Sequential)]
  private struct IoStatus { public IntPtr Status, Information; }
  [DllImport("ntdll.dll")]
  private static extern int NtCreateFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes, out IoStatus status, IntPtr allocation, uint fileAttributes, uint share, uint disposition, uint options, IntPtr ea, uint eaLength);
  [DllImport("ntdll.dll")]
  private static extern int NtSetInformationFile(SafeFileHandle handle, out IoStatus status, IntPtr information, uint length, int infoClass);
  [DllImport("ntdll.dll")]
  private static extern int NtQueryDirectoryFile(SafeFileHandle handle, IntPtr evt, IntPtr apc, IntPtr context, out IoStatus status, IntPtr buffer, uint length, int infoClass, [MarshalAs(UnmanagedType.U1)] bool single, IntPtr name, [MarshalAs(UnmanagedType.U1)] bool restart);
  private static void Check(int status, string message) {
    if (status < 0) throw new NtStatusException(status, message + " (" + status.ToString("X8") + ")");
  }
  // A failed native call with its NT status: the Win32 code folds causes the walks tell apart (a delete-pending entry reads as
  // access denied).
  public sealed class NtStatusException : Win32Exception {
    public readonly int Status;
    public NtStatusException(int status, string message) : base((int)RtlNtStatusToDosError(status), message) { Status = status; }
  }
  // The entry or the directory being listed is gone, or going (delete pending): a walk skips it like an entry that is not found.
  private static bool Vanished(Exception error) {
    var native = error as NtStatusException;
    return native != null && (native.Status == unchecked((int)0xC0000034) || native.Status == unchecked((int)0xC000003A) ||
      native.Status == unchecked((int)0xC0000056) || native.Status == unchecked((int)0xC0000123));
  }
  public static SafeFileHandle OpenHome(string path, SecurityIdentifier user, bool create, bool readOnly = false, string expectedParentIdentity = null) {
    string fullPath = System.IO.Path.GetFullPath(path);
    string parentPath = System.IO.Path.GetDirectoryName(fullPath);
    string leaf = System.IO.Path.GetFileName(fullPath);
    if (String.IsNullOrEmpty(parentPath) || String.IsNullOrEmpty(leaf)) throw new InvalidOperationException("Directory path is invalid");
    using (SafeFileHandle parent = CreateFile(parentPath, expectedParentIdentity == null ? 0x00100001u : 0x00100081u, expectedParentIdentity == null ? 7u : 3u,
        IntPtr.Zero, 3, expectedParentIdentity == null ? 0x02000000u : 0x02200000u, IntPtr.Zero)) {
      if (parent.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "Directory parent handle could not be opened");
      if (expectedParentIdentity != null && ((Attributes(parent) & 0x400) != 0 || Identity(parent) != expectedParentIdentity))
        throw new InvalidOperationException("Directory parent identity changed");
      return OpenRelative(parent, leaf, user, create ? 3u : 1u, true, true, true, readOnly, readOnly ? 7u : 3u);
    }
  }
  public static bool ParentMatches(SafeFileHandle home, string childPath, SecurityIdentifier user) {
    string parentPath = System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(childPath));
    if (String.IsNullOrEmpty(parentPath)) return false;
    using (var parent = OpenHome(parentPath, user, false, true)) {
      if (parent == null) return false;
      var expected = FileIdentity(home);
      var actual = FileIdentity(parent);
      return expected.Volume == actual.Volume && expected.IndexHigh == actual.IndexHigh && expected.IndexLow == actual.IndexLow;
    }
  }
  public static SafeFileHandle OpenRelative(SafeFileHandle parent, string leaf, SecurityIdentifier user, uint disposition, bool directory, bool noReparse, bool boundary, bool readOnly = false, uint share = 3u, uint access = 0u) {
    if (String.IsNullOrEmpty(leaf) || leaf == "." || leaf == ".." || leaf.IndexOfAny(new char[] { '\\\\', '/', ':' }) >= 0) throw new InvalidOperationException("Directory leaf is invalid");
    IntPtr buffer = Marshal.StringToHGlobalUni(leaf);
    IntPtr memory = IntPtr.Zero;
    byte[] bytes = boundary ? Descriptor(user) : OwnerDescriptor(user);
    var security = GCHandle.Alloc(bytes, GCHandleType.Pinned);
    try {
      var name = new UnicodeString { Length = checked((ushort)(leaf.Length * 2)), MaximumLength = checked((ushort)(leaf.Length * 2 + 2)), Buffer = buffer };
      memory = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
      Marshal.StructureToPtr(name, memory, false);
      var attributes = new ObjectAttributes { Length = (uint)Marshal.SizeOf(typeof(ObjectAttributes)), Root = parent.DangerousGetHandle(), Name = memory, Attributes = noReparse ? 0x1040u : 0x40u, Descriptor = security.AddrOfPinnedObject() };
      SafeFileHandle handle;
      IoStatus io;
      int status = NtCreateFile(out handle, access != 0u ? access : readOnly ? 0x00120089u : 0x02100000u, ref attributes, out io, IntPtr.Zero, directory ? 0x10u : 0u, share, disposition, 0x00204020u | (directory ? 1u : 0u), IntPtr.Zero, 0);
      if (status == unchecked((int)0xC0000034)) { if (handle != null) handle.Dispose(); return null; }
      if (status < 0) {
        if (handle != null) handle.Dispose();
        if (status == unchecked((int)0xC000050B)) throw new InvalidOperationException("Directory is a link or junction");
        if (status == unchecked((int)0xC0000103)) throw new InvalidOperationException("Path is not a directory");
        Check(status, "Directory permission handle could not be opened");
      }
      if (noReparse && (Attributes(handle) & 0x400) != 0) {
        handle.Dispose();
        throw new InvalidOperationException("Directory is a link or junction");
      }
      return handle;
    } finally {
      security.Free();
      if (memory != IntPtr.Zero) Marshal.FreeHGlobal(memory);
      Marshal.FreeHGlobal(buffer);
      GC.KeepAlive(parent);
    }
  }
  private static byte[] OwnerDescriptor(SecurityIdentifier user) {
    var security = new RawSecurityDescriptor("O:" + user.Value);
    byte[] bytes = new byte[security.BinaryLength];
    security.GetBinaryForm(bytes, 0);
    return bytes;
  }
  private static long Attributes(SafeFileHandle handle) {
    long attributes;
    if (!GetFileInformationByHandleEx(handle, 9, out attributes, 8)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Directory attributes could not be read on the permission handle");
    return attributes;
  }
  public static DirectorySecurity Read(SafeFileHandle handle) {
    long attributes = Attributes(handle);
    if ((attributes & 0x400) != 0) throw new InvalidOperationException("Directory is a link or junction");
    if ((attributes & 0x10) == 0) throw new InvalidOperationException("Path is not a directory");
    var security = new DirectorySecurity();
    security.SetSecurityDescriptorBinaryForm(ReadDescriptor(handle));
    return security;
  }
  public static bool OwnerValid(DirectorySecurity security, SecurityIdentifier user, bool elevated) {
    string owner = security.GetOwner(typeof(SecurityIdentifier)).Value;
    return owner == user.Value || (elevated && owner == "${WINDOWS_ADMINISTRATORS_SID}");
  }
  // A deny entry never grants access (a sandbox confines its account with them), so both shapes evaluate allow entries alone.
  private static bool PrivateUser(FileSystemAccessRule rule, SecurityIdentifier user) {
    return rule.IdentityReference.Value == user.Value && rule.AccessControlType == AccessControlType.Allow &&
      (int)rule.FileSystemRights == ${WINDOWS_FILE_ALL_ACCESS} && (int)rule.InheritanceFlags == 3 && (int)rule.PropagationFlags == 0 && !rule.IsInherited;
  }
  public static bool OwnerOnly(DirectorySecurity security, SecurityIdentifier user, bool elevated) {
    if (!OwnerValid(security, user, elevated) || !security.AreAccessRulesProtected) return false;
    int own = 0, system = 0;
    foreach (FileSystemAccessRule entry in security.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
      if (entry.AccessControlType == AccessControlType.Deny) continue;
      if (entry.IdentityReference.Value == user.Value) { if (!PrivateUser(entry, user)) return false; own++; }
      else if (PrivateSystem(entry)) system++;
      else return false;
    }
    return own == 1 && system <= 1;
  }
  public static bool RootSafe(DirectorySecurity security, SecurityIdentifier user, bool elevated, int readMask) {
    if (!OwnerValid(security, user, elevated) || !security.AreAccessRulesProtected) return false;
    int ownRules = 0, system = 0;
    foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
      if (rule.AccessControlType == AccessControlType.Deny) continue;
      if (rule.IdentityReference.Value == user.Value) {
        ownRules++;
        if (!PrivateUser(rule, user)) return false;
      } else if (PrivateSystem(rule)) system++;
      else if (rule.AccessControlType != AccessControlType.Allow || (int)rule.InheritanceFlags != 0 ||
        (MapFileGenericRights((int)rule.FileSystemRights) & ~readMask) != 0) return false;
    }
    return ownRules == 1 && system <= 1;
  }
  private static int MapFileGenericRights(int mask) {
    uint rights = unchecked((uint)mask);
    return (int)((rights & 0x0fffffff)${WINDOWS_FILE_GENERIC_MAPPING.map(([generic, mapped]) => ` | ((rights & 0x${generic.toString(16)}) != 0 ? 0x${mapped.toString(16)}u : 0)`).join("")});
  }
  private static string[] RepairEntries(SafeFileHandle handle) {
    var entries = new System.Collections.Generic.List<string>();
    IntPtr buffer = Marshal.AllocHGlobal(65536);
    try {
      bool restart = true;
      while (true) {
        IoStatus io;
        int status = NtQueryDirectoryFile(handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out io, buffer, 65536, 12, true, IntPtr.Zero, restart);
        if (status == unchecked((int)0x80000006)) break;
        Check(status, "Repair directory enumeration failed");
        restart = false;
        string name = Marshal.PtrToStringUni(IntPtr.Add(buffer, 12), Marshal.ReadInt32(buffer, 8) / 2);
        if (name != "." && name != "..") entries.Add(name);
      }
      return entries.ToArray();
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  private static void Rename(SafeFileHandle handle, SafeFileHandle parent, string name, bool replace = false) {
    byte[] text = System.Text.Encoding.Unicode.GetBytes(name);
    int rootOffset = IntPtr.Size == 8 ? 8 : 4;
    int lengthOffset = rootOffset + IntPtr.Size;
    int textOffset = lengthOffset + 4;
    int size = textOffset + text.Length;
    IntPtr memory = Marshal.AllocHGlobal(size);
    try {
      for (int i = 0; i < size; i++) Marshal.WriteByte(memory, i, 0);
      if (replace) Marshal.WriteByte(memory, 0, 1);
      Marshal.WriteIntPtr(memory, rootOffset, parent.DangerousGetHandle());
      Marshal.WriteInt32(memory, lengthOffset, text.Length);
      Marshal.Copy(text, 0, IntPtr.Add(memory, textOffset), text.Length);
      IoStatus io;
      Check(NtSetInformationFile(handle, out io, memory, (uint)size, 10), "Repair rename failed");
    } finally { Marshal.FreeHGlobal(memory); GC.KeepAlive(parent); }
  }
  private static bool Delete(SafeFileHandle handle, SecurityIdentifier user) {
    long attributes = Attributes(handle);
    if ((attributes & 0x410) == 0x10) {
      foreach (string name in RepairEntries(handle)) {
        using (var child = OpenRelative(handle, name, user, 1, false, false, false)) {
          if (child == null) throw new InvalidOperationException("Repair entry disappeared during deletion");
          Delete(child, user);
        }
      }
    }
    IntPtr memory = Marshal.AllocHGlobal(4);
    try {
      Marshal.WriteInt32(memory, 0x1 | 0x2 | 0x10);
      IoStatus io;
      int status = NtSetInformationFile(handle, out io, memory, 4, 64);
      return status >= 0;
    } finally { Marshal.FreeHGlobal(memory); }
  }
  private static bool Named(string name, string expected) {
    return String.Equals(name, expected, StringComparison.OrdinalIgnoreCase);
  }
  /**
   * Remove one item below an anchor directory through handles only: every directory on the way is opened relative to its parent
   * without following a reparse point, and the item itself is opened as the reparse point when it is one, so a link or junction
   * is deleted as an entry and its target is never touched. Returns false when the item does not exist.
   */
  public static bool RemoveItem(string anchor, string[] segments, SecurityIdentifier user) {
    if (segments == null || segments.Length == 0) throw new InvalidOperationException("Item path is invalid");
    SafeFileHandle current = OpenHome(anchor, user, false);
    try {
      for (int index = 0; index < segments.Length - 1; index++) {
        SafeFileHandle next = OpenRelative(current, segments[index], user, 1, true, true, false);
        current.Dispose();
        current = next;
        if (current == null) return false;
      }
      using (var item = OpenRelative(current, segments[segments.Length - 1], user, 1, false, false, false)) {
        if (item == null) return false;
        if (!Delete(item, user)) throw new InvalidOperationException("Item removal failed");
        return true;
      }
    } finally { if (current != null) current.Dispose(); }
  }
  private static int Copy(SafeFileHandle source, SafeFileHandle destination, SecurityIdentifier user) {
    int skipped = 0;
    foreach (string name in RepairEntries(source)) {
      // Trust-state files never travel with a copy: each commit writes them fresh (R3).
      // Compared without case: in a case-sensitive directory a differently cased copy must not slip through either.
      if (Named(name, RepairMarker) || Named(name, NoticeMarker) || Named(name, ConfigurationMarker) || Named(name, "${AVE_HOME_TRUST_MANIFEST_NAME}") || Named(name, "${AVE_HOME_CONFIGURATION_SOURCES_NAME}")) continue;
      using (var child = OpenRelative(source, name, user, 1, false, false, false)) {
        if (child == null) throw new InvalidOperationException("Repair entry disappeared during copy");
        long attributes = Attributes(child);
        if ((attributes & 0x400) != 0) { skipped++; continue; }
        bool directory = (attributes & 0x10) != 0;
        using (var copy = OpenRelative(destination, name, user, 2, directory, true, false)) {
          if (directory) skipped += Copy(child, copy, user);
          else {
            using (var input = new System.IO.FileStream(child, System.IO.FileAccess.Read))
            using (var output = new System.IO.FileStream(copy, System.IO.FileAccess.Write)) {
              input.CopyTo(output);
              output.Flush(true);
            }
          }
        }
      }
    }
    return skipped;
  }
  public static bool RecoverConfigurationCommit(string path, SecurityIdentifier user, bool elevated) {
    using (var home = OpenHome(path, user, false, true)) {
      if (home == null) return false;
      if (!RootSafe(Read(home), user, elevated, ${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS})) throw new InvalidOperationException("Configuration home protection is unverified");
      using (var directory = OpenRelative(home, "config", user, 1, true, true, true, false, 3u)) {
        if (directory == null) return false;
        if (!OwnerOnly(Read(directory), user, elevated)) throw new InvalidOperationException("Configuration boundary protection is unverified");
        using (var marker = OpenRelative(directory, ConfigurationMarker, user, 1, false, true, false, false)) {
          if (marker == null) return false;
          if ((Attributes(marker) & 0x410) != 0) throw new InvalidOperationException("Configuration marker is not a regular file");
          if (MarkerContentValid(marker)) return true;
        }
        using (var marker = OpenRelative(directory, ConfigurationMarker, user, 1, false, true, false)) {
          if (marker == null || !Delete(marker, user)) throw new InvalidOperationException("Configuration marker recovery failed");
        }
        return false;
      }
    }
  }
  public static string[] CleanupConfiguration(string path, string directory, string[] names, SecurityIdentifier user, bool elevated) {
    var diagnostics = new System.Collections.Generic.List<string>();
    using (var home = OpenHome(path, user, false)) {
      if (home == null || !RootSafe(Read(home), user, elevated, ${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS})) throw new InvalidOperationException("Configuration home protection is unverified");
      using (var boundary = OpenRelative(home, directory, user, 1, true, true, true, true)) {
        if (boundary == null || !OwnerOnly(Read(boundary), user, elevated) || !HasMarker(boundary, ConfigurationMarker, user)) throw new InvalidOperationException("Committed configuration protection is unverified");
        string manifest = "";
        using (var record = OpenRelative(boundary, ".ave-config-sources.json", user, 1, false, true, false, true)) {
          if (record != null) {
            if ((Attributes(record) & 0x410) != 0) throw new InvalidOperationException("Configuration source record is not a regular file");
            using (var input = new System.IO.FileStream(record, System.IO.FileAccess.Read))
            using (var reader = new System.IO.StreamReader(input)) manifest = reader.ReadToEnd();
          }
        }
        foreach (string name in names) {
          string oldPath = System.IO.Path.Combine(path, name);
          try {
            using (var source = OpenRelative(home, name, user, 1, false, false, false, false, 1)) {
              if (source == null) continue;
              if ((Attributes(source) & 0x410) != 0) { diagnostics.Add("Legacy configuration is a link or non-regular file: " + oldPath); continue; }
              string hash;
              using (var input = new System.IO.FileStream(source, System.IO.FileAccess.Read)) {
                if (input.Length == 0) continue;
                using (var digest = System.Security.Cryptography.SHA256.Create()) hash = Convert.ToBase64String(digest.ComputeHash(input));
                string quote = ((char)34).ToString();
                var recorded = System.Text.RegularExpressions.Regex.Match(manifest, quote + System.Text.RegularExpressions.Regex.Escape(name) + quote + "\\\\s*:\\\\s*" + quote + "([A-Za-z0-9+/=]+)" + quote);
                if (recorded.Success && recorded.Groups[1].Value == hash) {
                  if (!Delete(source, user)) diagnostics.Add("Legacy configuration cleanup failed: " + oldPath);
                } else {
                  string aside = null;
                  var sourceIdentity = FileIdentity(source);
                  foreach (string candidate in RepairEntries(home)) {
                    if (!candidate.StartsWith(name + ".post-migration-", StringComparison.Ordinal)) continue;
                    try {
                      using (var preserved = OpenRelative(home, candidate, user, 1, false, true, false, true, 1)) {
                        if (preserved == null || (Attributes(preserved) & 0x410) != 0) continue;
                        var identity = FileIdentity(preserved);
                        if (identity.Links != 1 || (identity.Volume == sourceIdentity.Volume && identity.IndexHigh == sourceIdentity.IndexHigh && identity.IndexLow == sourceIdentity.IndexLow)) continue;
                        var descriptor = new RawSecurityDescriptor(ReadDescriptor(preserved), 0);
                        if (descriptor.Owner == null || descriptor.Owner.Value != user.Value || descriptor.DiscretionaryAcl == null) continue;
                        bool explicitAce = false;
                        foreach (GenericAce ace in descriptor.DiscretionaryAcl) {
                          if ((ace.AceFlags & AceFlags.Inherited) == 0) { explicitAce = true; break; }
                        }
                        if (explicitAce) continue;
                        using (var previous = new System.IO.FileStream(preserved, System.IO.FileAccess.Read)) {
                          if (previous.Length != input.Length) continue;
                          input.Position = 0;
                          bool identical = true;
                          for (long offset = 0; identical && offset < input.Length; offset++) identical = input.ReadByte() == previous.ReadByte();
                          if (identical) { aside = candidate; break; }
                        }
                      }
                    } catch (Exception) { continue; }
                  }
                  if (aside == null) {
                    aside = name + ".post-migration-" + DateTime.UtcNow.ToString("yyyyMMddTHHmmssfffffffZ");
                    // A fresh file inherits the parent DACL; copying bytes never transfers source ACEs.
                    using (var copy = OpenRelative(home, aside, user, 2, false, true, false))
                    using (var output = new System.IO.FileStream(copy, System.IO.FileAccess.Write)) {
                      input.Position = 0;
                      input.CopyTo(output);
                      output.Flush(true);
                    }
                  }
                  if (!Delete(source, user)) throw new InvalidOperationException("Legacy configuration source deletion failed");
                  diagnostics.Add("Legacy configuration preserved at " + System.IO.Path.Combine(path, aside));
                }
              }
            }
          } catch (Exception error) { diagnostics.Add("Legacy configuration cleanup failed: " + oldPath + ": " + error.Message); }
        }
      }
    }
    return diagnostics.ToArray();
  }
  // Commit a fresh configuration: write each absent document, refuse (and write nothing) when a document already present differs
  // from what this commit would write, then write the trust-state files fresh and the marker last. Root files are never copied.
  public static string[] CommitConfiguration(string path, string directory, string[] names, SecurityIdentifier user, bool elevated, string[] contents, string manifest) {
    var diagnostics = new System.Collections.Generic.List<string>();
    using (var home = OpenHome(path, user, false)) {
      if (home == null || !RootSafe(Read(home), user, elevated, ${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS})) throw new InvalidOperationException("Configuration home protection is unverified");
      using (var destination = OpenRelative(home, directory, user, 1, true, true, true)) {
        if (destination == null || !OwnerOnly(Read(destination), user, elevated)) throw new InvalidOperationException("Configuration boundary protection is unverified");
        var absent = new bool[names.Length];
        for (int index = 0; index < names.Length; index++) {
          byte[] expected = System.Text.Encoding.UTF8.GetBytes(contents[index]);
          using (var existing = OpenRelative(destination, names[index], user, 1, false, true, false, true, 1)) {
            if (existing == null) { absent[index] = true; continue; }
            if ((Attributes(existing) & 0x410) != 0) { diagnostics.Add("${AVE_HOME_CONFIGURATION_RECOVERY}: " + System.IO.Path.Combine(path, directory, names[index])); continue; }
            using (var input = new System.IO.FileStream(existing, System.IO.FileAccess.Read))
            using (var bytes = new System.IO.MemoryStream()) {
              input.CopyTo(bytes);
              byte[] previous = bytes.ToArray();
              bool identical = previous.Length == expected.Length;
              for (int offset = 0; identical && offset < previous.Length; offset++) identical = previous[offset] == expected[offset];
              if (!identical) diagnostics.Add("${AVE_HOME_CONFIGURATION_RECOVERY}: " + System.IO.Path.Combine(path, directory, names[index]));
            }
          }
        }
        if (diagnostics.Count > 0) return diagnostics.ToArray();
        for (int index = 0; index < names.Length; index++) {
          if (absent[index]) WriteStaged(destination, names[index], System.Text.Encoding.UTF8.GetBytes(contents[index]), user);
        }
        WriteStaged(destination, "${AVE_HOME_CONFIGURATION_SOURCES_NAME}", System.Text.Encoding.UTF8.GetBytes("{}"), user);
        WriteStaged(destination, "${AVE_HOME_TRUST_MANIFEST_NAME}", System.Text.Encoding.UTF8.GetBytes(manifest), user);
        EnsureMarker(destination, ConfigurationMarker, user);
        if (!HasMarker(destination, ConfigurationMarker, user)) throw new InvalidOperationException("Configuration migration marker is invalid");
      }
    }
    return diagnostics.ToArray();
  }
  private static void WriteStaged(SafeFileHandle destination, string name, byte[] contents, SecurityIdentifier user) {
    string staged = "." + name + ".migration-" + Guid.NewGuid().ToString("N");
    using (var copy = OpenRelative(destination, staged, user, 2, false, true, false))
    using (var output = new System.IO.FileStream(copy, System.IO.FileAccess.Write)) {
      output.Write(contents, 0, contents.Length);
      output.Flush(true);
      Rename(copy, destination, name, true);
    }
  }
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern uint SetSecurityInfo(SafeFileHandle handle, int type, uint info, byte[] owner, IntPtr group, byte[] dacl, IntPtr sacl);
  public static void ClaimRuntimeRoot(SafeFileHandle home, string name, SecurityIdentifier user) {
    if (name != "subscription-runtimes") throw new InvalidOperationException("Runtime ownership claim boundary is invalid");
    using (var handle = OpenRelative(home, name, user, 1, true, true, true)) {
      if (handle == null) return;
      string owner = Read(handle).GetOwner(typeof(SecurityIdentifier)).Value;
      if (owner == user.Value) return;
      if (owner != "S-1-5-32-544") throw new InvalidOperationException("Directory is owned by another account");
      byte[] sid = new byte[user.BinaryLength];
      user.GetBinaryForm(sid, 0);
      RawAcl acl = new RawSecurityDescriptor(PrivateDacl(user)).DiscretionaryAcl;
      byte[] access = new byte[acl.BinaryLength];
      acl.GetBinaryForm(access, 0);
      uint result = SetSecurityInfo(handle, 1, 0x80000005u, sid, IntPtr.Zero, access, IntPtr.Zero);
      if (result != 0) throw new Win32Exception((int)result);
      if (!OwnerOnly(Read(handle), user, false)) throw new InvalidOperationException("Runtime ownership claim protection is unverified");
    }
  }
  // The allows other than the user's own and one SYSTEM private entry; system says whether that entry is there.
  private static System.Collections.Generic.List<int> ForeignAllows(RawSecurityDescriptor descriptor, SecurityIdentifier user, out bool system) {
    system = false;
    if (descriptor.Owner != user || descriptor.DiscretionaryAcl == null ||
        (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0) return null;
    var foreign = new System.Collections.Generic.List<int>();
    bool ownerGrant = false;
    for (int i = 0; i < descriptor.DiscretionaryAcl.Count; i++) {
      var ace = descriptor.DiscretionaryAcl[i] as CommonAce;
      if (ace == null || ace.IsCallback || ((int)ace.AceFlags & ~0x1f) != 0) return null;
      if (ace.AceType == AceType.AccessDenied) continue;
      if (ace.AceType != AceType.AccessAllowed || ace.IsInherited) return null;
      if (ace.SecurityIdentifier != user) {
        if (!system && PrivateSystemAce(ace)) system = true;
        else foreign.Add(i);
        continue;
      }
      if (ownerGrant || ace.AccessMask != 0x1f01ff || ace.AceFlags != (AceFlags.ObjectInherit | AceFlags.ContainerInherit)) return null;
      ownerGrant = true;
    }
    return ownerGrant ? foreign : null;
  }
  private static RawSecurityDescriptor ReadHomeDescriptor(SafeFileHandle home) {
    if ((Attributes(home) & 0x410) != 0x10) throw new InvalidOperationException("Home is a link or junction or is not a directory");
    return new RawSecurityDescriptor(ReadDescriptor(home), 0);
  }
  private static bool LegacyRootRepairable(RawSecurityDescriptor descriptor, SecurityIdentifier user) {
    if (descriptor.Owner != user || descriptor.DiscretionaryAcl == null ||
        (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0) return false;
    bool userEntry = false;
    foreach (GenericAce entry in descriptor.DiscretionaryAcl) {
      var ace = entry as CommonAce;
      if (ace == null || ace.IsCallback || ((int)ace.AceFlags & ~0x1f) != 0 ||
          (ace.AceType != AceType.AccessAllowed && ace.AceType != AceType.AccessDenied)) return false;
      if (!ace.IsInherited && (ace.SecurityIdentifier != user || ace.AceType != AceType.AccessAllowed)) return false;
      if (ace.SecurityIdentifier == user) userEntry = true;
      else if (!ace.IsInherited || (ace.SecurityIdentifier.Value != "S-1-5-18" && ace.SecurityIdentifier.Value != "S-1-5-32-544")) return false;
    }
    return userEntry;
  }
  private static int RepairRoot(SafeFileHandle home, SecurityIdentifier user) {
    var previous = ReadHomeDescriptor(home);
    bool system;
    var foreign = ForeignAllows(previous, user, out system);
    if (foreign != null && foreign.Count == 0 && system) return -2;
    var dacl = previous.DiscretionaryAcl;
    int removed;
    if (foreign == null) {
      if (!LegacyRootRepairable(previous, user)) return -1;
      removed = 0;
      foreach (CommonAce ace in dacl) if (ace.SecurityIdentifier != user) removed++;
      dacl = new RawSecurityDescriptor(Descriptor(user), 0).DiscretionaryAcl;
    } else {
      removed = foreign.Count;
      for (int i = foreign.Count - 1; i >= 0; i--) dacl.RemoveAce(foreign[i]);
      if (!system) dacl.InsertAce(dacl.Count, new CommonAce(AceFlags.ObjectInherit | AceFlags.ContainerInherit, AceQualifier.AccessAllowed, ${WINDOWS_FILE_ALL_ACCESS}, SystemSid, false, null));
    }
    var flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected | ControlFlags.SelfRelative;
    if (foreign == null || (previous.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0) flags |= ControlFlags.DiscretionaryAclAutoInherited;
    var replacement = new RawSecurityDescriptor(flags, null, null, null, dacl);
    byte[] bytes = new byte[replacement.BinaryLength];
    replacement.GetBinaryForm(bytes, 0);
    // Changing only the DACL with this API leaves existing descendants untouched.
    Check(NtSetSecurityObject(home, 4u, bytes), "Home root repair failed");
    var current = ReadHomeDescriptor(home);
    bool systemAfter;
    var remaining = ForeignAllows(current, user, out systemAfter);
    if (remaining == null || remaining.Count != 0 || !systemAfter || previous.Group != current.Group || !SameAces(dacl, current.DiscretionaryAcl))
      throw new InvalidOperationException("Home root repair protection is unverified");
    // Adding only SYSTEM's entry removed nothing: it is no repair to report.
    return foreign != null && removed == 0 ? -2 : removed;
  }
  private static bool SameAces(RawAcl expected, RawAcl actual) {
    if (expected.Count != actual.Count) return false;
    for (int i = 0; i < expected.Count; i++) if (!expected[i].Equals(actual[i])) return false;
    return true;
  }
  [DllImport("ntdll.dll")]
  private static extern int NtSetSecurityObject(SafeFileHandle handle, uint info, byte[] descriptor);
  // The root repair writes only the root (NtSetSecurityObject, no propagation), so a workspace made under the older, unprotected root
  // keeps that root's stale inherited entries until it is rewritten here. Every boot whose root passes RootSafe checks this one
  // directory, the cwd and default workspace root: when its inherited entries are anything but the single entry a RootSafe root
  // passes down (the user's FullControl, object and container inherit), it is rewritten as its explicit entries in order followed
  // by that entry. NtSetSecurityObject computes no inheritance, so the result is exactly this, and it is read back.
  // Running every boot, not only in the boot that repaired the root, is what retries a boot whose rewrite failed.
  // The workspace is the app's cwd, so it is opened for exactly READ_CONTROL, WRITE_DAC, FILE_READ_ATTRIBUTES and SYNCHRONIZE
  // with full sharing: a request that could include DELETE is a sharing violation against the process's own cwd handle (CI run
  // 41469456420). A link, a non-directory, a protected DACL or a foreign owner is "left"; one that cannot be opened or read is
  // "unavailable", which the boot reports. The boot that repaired the root also re-inherits the other descendants (ReinheritHome).
  public static string ReinheritWorkspace(SafeFileHandle home, SecurityIdentifier user) { return ReinheritChild(home, "workspace", user, false); }
  private static string ReinheritChild(SafeFileHandle home, string name, SecurityIdentifier user, bool elevated) {
    SafeFileHandle handle;
    try { handle = OpenRelative(home, name, user, 1, true, true, false, false, 7u, 0x00160080u); }
    catch (InvalidOperationException) { return "left"; }
    catch (Win32Exception) { return "unavailable"; }
    if (handle == null) return "absent";
    using (handle) {
      RawSecurityDescriptor raw;
      try { raw = new RawSecurityDescriptor(ReadDescriptor(handle), 0); }
      catch (Win32Exception) { return "unavailable"; }
      if (raw.DiscretionaryAcl == null) return "left";
      if (raw.Owner == null || (raw.Owner.Value != user.Value && !(elevated && raw.Owner.Value == "${WINDOWS_ADMINISTRATORS_SID}"))) return "left";
      bool protectedChild = (raw.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
      if (protectedChild) {
        if (name != "homes") return "left";
        var protectedAcl = raw.DiscretionaryAcl;
        // See hasPrivateHomesGrants.
        if (protectedAcl.Count == 2 &&
          ((PrivateGrant(protectedAcl[0], user) && PrivateGrant(protectedAcl[1], SystemSid)) ||
           (PrivateGrant(protectedAcl[0], SystemSid) && PrivateGrant(protectedAcl[1], user)))) return "clean";
        if (protectedAcl.Count != 1 || !PrivateGrant(protectedAcl[0], user)) return "protected-invalid";
      }
      bool system;
      try { system = GrantsSystem(new RawSecurityDescriptor(ReadDescriptor(home), 0).DiscretionaryAcl); }
      catch (Win32Exception) { return "unavailable"; }
      if (!protectedChild && !StaleInheritance(raw.DiscretionaryAcl, user, system)) return "clean";
      var acl = new RawAcl(GenericAcl.AclRevision, raw.DiscretionaryAcl.Count + 1);
      int index = 0;
      // Explicit entries are kept in order, and so is an inherited deny (a sandbox deny on the root flows here): a deny is
      // never stale, and dropping it would only widen what the sandbox account can do in the workspace.
      // A legacy protected homes replaces its sole explicit grant with the inherited grant below.
      if (!protectedChild) {
        foreach (GenericAce ace in raw.DiscretionaryAcl) {
          if ((ace.AceFlags & AceFlags.Inherited) == 0 || InheritedDeny(ace)) acl.InsertAce(index++, ace.Copy());
        }
      }
      acl.InsertAce(index++, new CommonAce(AceFlags.ObjectInherit | AceFlags.ContainerInherit | AceFlags.Inherited,
        AceQualifier.AccessAllowed, 0x1f01ff, user, false, null));
      if (system) acl.InsertAce(index, new CommonAce(AceFlags.ObjectInherit | AceFlags.ContainerInherit | AceFlags.Inherited,
        AceQualifier.AccessAllowed, 0x1f01ff, SystemSid, false, null));
      var descriptor = new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclAutoInherited |
        ControlFlags.SelfRelative, null, null, null, acl);
      byte[] bytes = new byte[descriptor.BinaryLength];
      descriptor.GetBinaryForm(bytes, 0);
      Check(NtSetSecurityObject(handle, 4u, bytes), "Inheritance reset failed: " + name);
      var current = new RawSecurityDescriptor(ReadDescriptor(handle), 0);
      if (current.DiscretionaryAcl == null || (protectedChild
        ? current.DiscretionaryAcl.Count != 2 || StaleInheritance(current.DiscretionaryAcl, user, system) ||
          (current.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0
        : StaleInheritance(current.DiscretionaryAcl, user, system))) {
        throw new InvalidOperationException("Inheritance reset is unverified: " + name);
      }
      return "rewritten";
    }
  }
  private static bool InheritedDeny(GenericAce ace) {
    var common = ace as CommonAce;
    return (ace.AceFlags & AceFlags.Inherited) != 0 && common != null && common.AceQualifier == AceQualifier.AccessDenied;
  }
  // True unless the inherited allow entries are exactly the ones a RootSafe root passes down to a child directory: the user's and,
  // when the root grants it, SYSTEM's. An inherited deny is not stale: RootSafe evaluates allow entries alone, so a safe root may
  // pass one down.
  public static bool StaleInheritance(RawAcl acl, SecurityIdentifier user, bool system) {
    bool own = false, seenSystem = false;
    foreach (GenericAce ace in acl) {
      if ((ace.AceFlags & AceFlags.Inherited) == 0 || InheritedDeny(ace)) continue;
      var common = ace as CommonAce;
      if (common == null || common.AceQualifier != AceQualifier.AccessAllowed || common.IsCallback ||
        common.AccessMask != 0x1f01ff || ace.AceFlags != (AceFlags.ObjectInherit | AceFlags.ContainerInherit | AceFlags.Inherited)) return true;
      if (common.SecurityIdentifier.Value == user.Value && !own) own = true;
      else if (system && common.SecurityIdentifier == SystemSid && !seenSystem) seenSystem = true;
      else return true;
    }
    return !own || seenSystem != system;
  }
  // The entries one parent entry passes down to a child, as the system computes inheritance: a file takes an OI entry, a
  // directory a CI entry (with OI and CI kept unless NP) or an OI-only entry as inherit-only (none with NP). CREATOR OWNER and
  // generic rights take effect as the owner and mapped rights, with an inherit-only copy carrying the original further down.
  private static void Inherit(RawAcl target, ref int index, CommonAce source, bool directory, SecurityIdentifier owner) {
    var flags = source.AceFlags;
    var propagation = flags & (AceFlags.ObjectInherit | AceFlags.ContainerInherit);
    bool objects = (flags & AceFlags.ObjectInherit) != 0, containers = (flags & AceFlags.ContainerInherit) != 0;
    bool noPropagate = (flags & AceFlags.NoPropagateInherit) != 0;
    if (source.IsCallback || (directory ? !(objects || containers) : !objects)) return;
    bool creator = source.SecurityIdentifier.Value == "S-1-3-0";
    int mapped = MapFileGenericRights(source.AccessMask);
    bool effective = !directory || containers;
    bool propagate = directory && !noPropagate;
    bool split = creator || mapped != source.AccessMask;
    var principal = creator ? owner : source.SecurityIdentifier;
    if (effective && principal != null) {
      target.InsertAce(index++, new CommonAce(AceFlags.Inherited | (propagate && !split ? propagation : AceFlags.None),
        source.AceQualifier, mapped, principal, false, null));
    }
    if (propagate && (split || !effective)) {
      target.InsertAce(index++, new CommonAce(AceFlags.Inherited | AceFlags.InheritOnly | propagation,
        source.AceQualifier, source.AccessMask, source.SecurityIdentifier, false, null));
    }
  }
  // What a child with no DACL of its own inherits from its parent: every allow and deny the parent passes down, in order.
  public static RawAcl InheritedAcl(RawAcl parent, bool directory, SecurityIdentifier owner) {
    var acl = new RawAcl(GenericAcl.AclRevision, parent.Count * 2);
    int index = 0;
    foreach (GenericAce entry in parent) {
      var source = entry as CommonAce;
      if (source != null && (source.AceQualifier == AceQualifier.AccessAllowed || source.AceQualifier == AceQualifier.AccessDenied)) {
        Inherit(acl, ref index, source, directory, owner);
      }
    }
    return acl;
  }
  // An inherited allow is still passed down while the parent holds an inheritable allow (OI for a file, OI or CI for a directory)
  // for the same principal, CREATOR OWNER standing for the owner, whose rights cover it. A null parent (a protected DACL)
  // computes no inheritance, so its entries are kept.
  public static bool PassedDown(RawAcl parent, CommonAce ace, bool directory, SecurityIdentifier owner) {
    if (parent == null) return true;
    AceFlags inherit = directory ? (AceFlags.ObjectInherit | AceFlags.ContainerInherit) : AceFlags.ObjectInherit;
    foreach (GenericAce entry in parent) {
      var source = entry as CommonAce;
      if (source == null || source.AceQualifier != AceQualifier.AccessAllowed || source.IsCallback || (source.AceFlags & inherit) == 0) continue;
      bool principal = source.SecurityIdentifier == ace.SecurityIdentifier ||
        (source.SecurityIdentifier.Value == "S-1-3-0" && owner != null && owner == ace.SecurityIdentifier);
      if (principal && (MapFileGenericRights(ace.AccessMask) & ~MapFileGenericRights(source.AccessMask)) == 0) return true;
    }
    return false;
  }
  // The child's entries without the inherited allows its parent no longer passes down and, with stripForeign, without explicit
  // allows for a principal other than the user, SYSTEM or Administrators. Denies and the order are kept. When something was dropped
  // and no allow for the user is left, the user's entries the parent passes down (its own, or CREATOR OWNER's when the user owns
  // the child) are inherited again with the parent's rights and propagation (a tree moved in reached the user only through a dropped
  // group entry), so the result grants no one but the user anything the input did not.
  public static RawAcl Reinherited(RawAcl current, RawAcl parent, bool directory, SecurityIdentifier owner, SecurityIdentifier user, bool stripForeign, out int dropped) {
    var acl = new RawAcl(current.Revision, current.Count + 2);
    int index = 0;
    dropped = 0;
    // What the parent passes down to the user as effective rights on this child; an allow the user keeps covers it only when it
    // takes effect here (not inherit-only) with at least those rights.
    int passedToUser = 0;
    if (parent != null) {
      foreach (GenericAce entry in parent) {
        var source = entry as CommonAce;
        if (source == null || source.AceQualifier != AceQualifier.AccessAllowed || source.IsCallback) continue;
        if ((source.AceFlags & (directory ? AceFlags.ContainerInherit : AceFlags.ObjectInherit)) == 0) continue;
        if (source.SecurityIdentifier == user || (source.SecurityIdentifier.Value == "S-1-3-0" && owner != null && owner == user)) passedToUser |= MapFileGenericRights(source.AccessMask);
      }
    }
    bool userAllowed = false;
    foreach (GenericAce entry in current) {
      var ace = entry as CommonAce;
      bool allow = ace != null && ace.AceQualifier == AceQualifier.AccessAllowed;
      bool inherited = (entry.AceFlags & AceFlags.Inherited) != 0;
      if (allow && inherited && !PassedDown(parent, ace, directory, owner)) { dropped++; continue; }
      if (allow && !inherited && stripForeign && ace.SecurityIdentifier != user &&
          ace.SecurityIdentifier.Value != "S-1-5-18" && ace.SecurityIdentifier.Value != "${WINDOWS_ADMINISTRATORS_SID}") { dropped++; continue; }
      if (allow && ace.SecurityIdentifier == user && (entry.AceFlags & AceFlags.InheritOnly) == 0 &&
          (passedToUser & ~MapFileGenericRights(ace.AccessMask)) == 0) userAllowed = true;
      acl.InsertAce(index++, entry.Copy());
    }
    if (dropped > 0 && !userAllowed && parent != null) {
      foreach (GenericAce entry in parent) {
        var source = entry as CommonAce;
        if (source == null || source.AceQualifier != AceQualifier.AccessAllowed) continue;
        bool forUser = source.SecurityIdentifier == user || (source.SecurityIdentifier.Value == "S-1-3-0" && owner != null && owner == user);
        if (forUser) Inherit(acl, ref index, source, directory, owner);
      }
    }
    return acl;
  }
  // Rewrite one object's DACL as Reinherited computes it (NtSetSecurityObject: no propagation, inherited entries stay inherited),
  // then read it back. Returns whether it changed; acl is the DACL its children inherit from now.
  private static bool ReinheritObject(SafeFileHandle handle, RawAcl parent, bool directory, SecurityIdentifier user, bool stripForeign, out RawAcl acl, out bool isProtected) {
    var raw = new RawSecurityDescriptor(ReadDescriptor(handle), 0);
    acl = raw.DiscretionaryAcl;
    isProtected = (raw.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
    RawAcl next;
    ControlFlags flags;
    if (acl == null) {
      // No DACL grants everyone everything: the entry takes what its parent passes down, as an unprotected child.
      if (parent == null) return false;
      next = InheritedAcl(parent, directory, raw.Owner);
      flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclAutoInherited | ControlFlags.SelfRelative;
      isProtected = false;
    } else {
      int dropped;
      next = Reinherited(acl, isProtected ? null : parent, directory, raw.Owner, user, stripForeign, out dropped);
      if (dropped == 0) return false;
      flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.SelfRelative |
        (raw.ControlFlags & (ControlFlags.DiscretionaryAclProtected | ControlFlags.DiscretionaryAclAutoInherited));
    }
    var descriptor = new RawSecurityDescriptor(flags, null, null, null, next);
    byte[] bytes = new byte[descriptor.BinaryLength];
    descriptor.GetBinaryForm(bytes, 0);
    Check(NtSetSecurityObject(handle, 4u, bytes), "Inheritance repair failed");
    var after = new RawSecurityDescriptor(ReadDescriptor(handle), 0).DiscretionaryAcl;
    if (after == null || !SameAces(next, after)) throw new InvalidOperationException("Inheritance repair is unverified");
    acl = next;
    return true;
  }
  // READ_CONTROL, WRITE_DAC, FILE_READ_ATTRIBUTES and SYNCHRONIZE with full sharing: never DELETE, which an open handle (the
  // process cwd among them) refuses to share, and never a file's data (FILE_READ_DATA is FILE_LIST_DIRECTORY's bit), which a file
  // closed to reading refuses. A directory is reopened to list it.
  private const uint ReinheritAccess = 0x00160080u;
  // Walk below an open directory through handles that never follow a link: each entry is rewritten against its parent's DACL
  // (counts[0]), one that cannot be opened, read or written is left (counts[1]), and the deadline stops the walk (counts[2] = 1).
  // A link is neither followed nor rewritten. A protected directory is a boundary of its own and is entered only on request.
  private static void ReinheritBelow(SafeFileHandle directory, RawAcl acl, SecurityIdentifier user, bool stripForeign, bool enterProtected, DateTime deadline, int[] counts) {
    ReinheritBelow(directory, "", acl, user, stripForeign, enterProtected, deadline, counts, null);
  }
  // What a whole-home repair could not do, by home-relative path: entries it may not rewrite (access denied: another account's
  // entry, or one that withholds WRITE_DAC from the user), entries that failed otherwise, and where the deadline stopped it.
  private sealed class RepairLog {
    public readonly System.Collections.Generic.List<string> Denied = new System.Collections.Generic.List<string>();
    public readonly System.Collections.Generic.List<string> Failed = new System.Collections.Generic.List<string>();
    public string StoppedAt;
    public void Left(string path, Exception error) {
      // Only a refusal of access is the entry's owner or permissions keeping the user out; anything else failed.
      var native = error as NtStatusException;
      var list = native != null && native.Status == unchecked((int)0xC0000022) ? Denied : Failed;
      if (list.Count < 12) list.Add(path);
    }
  }
  private static void ReinheritBelow(SafeFileHandle directory, string prefix, RawAcl acl, SecurityIdentifier user, bool stripForeign, bool enterProtected, DateTime deadline, int[] counts, RepairLog log) {
    string[] names;
    try { names = RepairEntries(directory); }
    catch (Exception error) { if (Vanished(error)) return; counts[1]++; if (log != null) log.Left(prefix.Length == 0 ? "." : prefix, error); return; }
    // The workspace holds the user's projects and is the largest subtree, so the rest of the home goes first.
    Array.Sort(names, (left, right) => (Named(left, "workspace") ? 1 : 0) - (Named(right, "workspace") ? 1 : 0));
    foreach (string name in names) {
      string path = prefix.Length == 0 ? name : prefix + "/" + name;
      if (DateTime.UtcNow > deadline) { counts[2] = 1; if (log != null && log.StoppedAt == null) log.StoppedAt = path; return; }
      try {
        using (var child = OpenRelative(directory, name, user, 1u, false, false, false, false, 7u, ReinheritAccess)) {
          if (child == null) continue;
          long attributes = Attributes(child);
          if ((attributes & 0x400) != 0) continue;
          bool isDirectory = (attributes & 0x10) != 0;
          RawAcl next;
          bool isProtected;
          if (ReinheritObject(child, acl, isDirectory, user, stripForeign, out next, out isProtected)) counts[0]++;
          if (isDirectory && next != null && (!isProtected || enterProtected)) {
            using (var listing = Reopen(child, 0x00120081u)) ReinheritBelow(listing, path, next, user, stripForeign, enterProtected, deadline, counts, log);
          }
        }
      } catch (Exception error) { if (Vanished(error)) continue; counts[1]++; if (log != null) log.Left(path, error); }
    }
  }
  // After the boot repair removed root grants: drop from every unprotected descendant the inherited allows the root no longer
  // passes down, so each child carries only what the root grants now. Explicit entries stay. Never throws; the boot reports
  // "rewritten left unfinished".
  // Open the directory a handle names again (an empty name relative to it, never a path), for other access rights.
  private static SafeFileHandle Reopen(SafeFileHandle directory, uint access) {
    IntPtr memory = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
    try {
      Marshal.StructureToPtr(new UnicodeString { Length = 0, MaximumLength = 0, Buffer = IntPtr.Zero }, memory, false);
      var attributes = new ObjectAttributes { Length = (uint)Marshal.SizeOf(typeof(ObjectAttributes)), Root = directory.DangerousGetHandle(), Name = memory, Attributes = 0x40u };
      SafeFileHandle handle;
      IoStatus io;
      int status = NtCreateFile(out handle, access, ref attributes, out io, IntPtr.Zero, 0x10u, 7u, 1u, 0x00204021u, IntPtr.Zero, 0);
      if (status < 0) { if (handle != null) handle.Dispose(); Check(status, "Directory could not be reopened"); }
      return handle;
    } finally { Marshal.FreeHGlobal(memory); GC.KeepAlive(directory); }
  }
  public static string ReinheritHome(SafeFileHandle home, SecurityIdentifier user, int budgetMs) {
    return ReinheritHome(home, user, budgetMs, null);
  }
  private static string ReinheritHome(SafeFileHandle home, SecurityIdentifier user, int budgetMs, RepairLog log) {
    var counts = new int[3];
    try {
      // The pinned boot handle cannot list; a reopen of the same object adds FILE_LIST_DIRECTORY.
      using (var listing = Reopen(home, 0x00120081u)) {
        var acl = new RawSecurityDescriptor(ReadDescriptor(listing), 0).DiscretionaryAcl;
        if (acl == null) counts[1]++;
        else ReinheritBelow(listing, "", acl, user, false, false, DateTime.UtcNow.AddMilliseconds(budgetMs), counts, log);
      }
    } catch (Exception error) { counts[1]++; if (log != null) log.Left(".", error); }
    return counts[0] + " " + counts[1] + " " + counts[2];
  }
  // Read-only: the entries below the home with no DACL, and the unprotected ones that keep another account's inherited allow their parent no longer passes
  // down, which ReinheritHome drops. Links and protected directories are not entered. The walk starts at top-level entry start
  // (modulo their count), so budgeted boots do not all spend the budget on the same prefix. "count stop writes" then up to 12
  // home-relative paths, each after a "|" (never in a name); stop is 0 for a whole walk, 1 for the deadline, 2 for a read error.
  public static string StaleHome(SafeFileHandle home, SecurityIdentifier user, int budgetMs, int start) {
    var found = new System.Collections.Generic.List<string>();
    var state = new int[3];
    try {
      using (var listing = Reopen(home, 0x00120081u)) {
        var acl = new RawSecurityDescriptor(ReadDescriptor(listing), 0).DiscretionaryAcl;
        if (acl == null) state[1] = 2;
        else StaleBelow(listing, "", acl, user, DateTime.UtcNow.AddMilliseconds(budgetMs), start, state, found);
      }
    } catch (Exception) { state[1] = 2; }
    var text = state[0] + " " + state[1] + " " + state[2];
    foreach (var path in found) text += "|" + path;
    return text;
  }
  // The whole-home scan the review runs after a boot scan stopped at its deadline: read-only, no deadline of its own.
  public static string ScanHome(string path, SecurityIdentifier user) {
    using (var home = OpenHome(path, user, false, true)) {
      if (home == null) throw new InvalidOperationException("Ave folder could not be opened");
      return StaleHome(home, user, Int32.MaxValue, 0);
    }
  }
  private static void StaleBelow(SafeFileHandle directory, string prefix, RawAcl acl, SecurityIdentifier user, DateTime deadline, int start, int[] state, System.Collections.Generic.List<string> found) {
    string[] names;
    try { names = RepairEntries(directory); }
    catch (Exception error) { if (!Vanished(error)) state[1] = 2; return; }
    Array.Sort(names, StringComparer.OrdinalIgnoreCase);
    if (names.Length > 0 && start != 0) {
      int offset = (int)((uint)start % (uint)names.Length);
      var rotated = new string[names.Length];
      for (int index = 0; index < names.Length; index++) rotated[index] = names[(index + offset) % names.Length];
      names = rotated;
    }
    foreach (string name in names) {
      if (DateTime.UtcNow > deadline) { state[1] = Math.Max(state[1], 1); return; }
      try {
        // READ_CONTROL, FILE_READ_ATTRIBUTES and SYNCHRONIZE only: a file is never opened for its data, which antivirus would scan
        // and a file closed to reading would refuse. A directory is reopened to list it.
        using (var child = OpenRelative(directory, name, user, 1u, false, false, false, false, 7u, 0x00120080u)) {
          if (child == null) continue;
          long attributes = Attributes(child);
          if ((attributes & 0x400) != 0) continue;
          bool isDirectory = (attributes & 0x10) != 0;
          var raw = new RawSecurityDescriptor(ReadDescriptor(child), 0);
          string path = prefix.Length == 0 ? name : prefix + "/" + name;
          // No DACL grants every account everything; what lies below it is reached through it, so the walk stops there.
          if (raw.DiscretionaryAcl == null) {
            state[0]++;
            state[2] = 1;
            if (found.Count < 12) found.Add(path);
            continue;
          }
          if ((raw.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0) continue;
          int stale = StaleForeign(raw.DiscretionaryAcl, acl, isDirectory, raw.Owner, user);
          if (stale > 0) {
            state[0]++;
            if (stale == 2) state[2] = 1;
            if (found.Count < 12) found.Add(path);
          }
          if (isDirectory) using (var listing = Reopen(child, 0x00120081u)) StaleBelow(listing, path, raw.DiscretionaryAcl, user, deadline, 0, state, found);
        }
      } catch (Exception error) { if (!Vanished(error)) state[1] = 2; }
    }
  }
  // 2 when another account keeps an inherited allow beyond read rights that the parent no longer passes down, 1 for read only.
  private static int StaleForeign(RawAcl acl, RawAcl parent, bool directory, SecurityIdentifier owner, SecurityIdentifier user) {
    int result = 0;
    foreach (GenericAce entry in acl) {
      var ace = entry as CommonAce;
      if (ace == null || ace.AceQualifier != AceQualifier.AccessAllowed || (entry.AceFlags & AceFlags.Inherited) == 0) continue;
      string sid = ace.SecurityIdentifier.Value;
      if (ace.SecurityIdentifier == user || sid == "S-1-5-18" || sid == "${WINDOWS_ADMINISTRATORS_SID}" || PassedDown(parent, ace, directory, owner)) continue;
      result = (MapFileGenericRights(ace.AccessMask) & ~${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS}) != 0 ? 2 : Math.Max(result, 1);
    }
    return result;
  }
  // The content review's whole-folder repair: below a RootSafe home, ReinheritHome from the root, then StaleHome again. Explicit
  // entries, owners, the root and protected subtrees are left. Lines: counts, the scan, denied paths, failed paths, where it stopped.
  public static string RepairInheritance(string path, SecurityIdentifier user, bool elevated, int budgetMs) {
    using (var home = OpenHome(path, user, false)) {
      if (home == null || !RootSafe(Read(home), user, elevated, ${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS})) throw new InvalidOperationException("Repair home protection is unverified");
      var log = new RepairLog();
      var repaired = ReinheritHome(home, user, budgetMs, log);
      return repaired + "\\n" + StaleHome(home, user, budgetMs, 0) + "\\n" + String.Join("|", log.Denied) + "\\n" + String.Join("|", log.Failed) + "\\n" + (log.StoppedAt ?? "");
    }
  }
  // The content review's "repair permissions": below a RootSafe home, each directory on the way to the item, the item and (for a
  // directory) its whole tree lose explicit foreign allows and the inherited allows their parent no longer passes down.
  public static string RepairAccess(string path, string[] segments, SecurityIdentifier user, bool elevated, int budgetMs) {
    if (segments == null || segments.Length == 0) throw new InvalidOperationException("Item path is invalid");
    var counts = new int[3];
    using (var home = OpenHome(path, user, false)) {
      if (home == null || !RootSafe(Read(home), user, elevated, ${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS})) throw new InvalidOperationException("Repair home protection is unverified");
      RawAcl acl = new RawSecurityDescriptor(ReadDescriptor(home), 0).DiscretionaryAcl;
      SafeFileHandle current = null;
      try {
        for (int index = 0; index < segments.Length; index++) {
          var next = OpenRelative(current ?? home, segments[index], user, 1u, false, false, false, false, 7u, ReinheritAccess);
          if (current != null) current.Dispose();
          current = next;
          if (current == null) throw new InvalidOperationException("Item does not exist");
          long attributes = Attributes(current);
          if ((attributes & 0x400) != 0) throw new InvalidOperationException("Item is a link or junction");
          bool directory = (attributes & 0x10) != 0;
          bool last = index == segments.Length - 1;
          if (!last && !directory) throw new InvalidOperationException("Item path is invalid");
          RawAcl rewritten;
          bool isProtected;
          if (ReinheritObject(current, acl, directory, user, true, out rewritten, out isProtected)) counts[0]++;
          acl = rewritten;
          if (last && directory) using (var listing = Reopen(current, 0x00120081u)) ReinheritBelow(listing, acl, user, true, true, DateTime.UtcNow.AddMilliseconds(budgetMs), counts);
        }
      } finally { if (current != null) current.Dispose(); }
    }
    return counts[0] + " " + counts[1] + " " + counts[2];
  }
  public static int Repair(SafeFileHandle home, string name, SecurityIdentifier user, bool elevated, string path = "") {
    CleanupWarnings.Clear();
    string step = "open";
    string pending = name + ".unprotected-recovery";
    string complete = name + ".unprotected-complete";
    SafeFileHandle live = null, aside = null, finished = null;
    bool fresh = false;
    try {
      live = OpenRelative(home, name, user, 1, true, true, true);
      aside = OpenRelative(home, pending, user, 1, true, true, false);
      finished = OpenRelative(home, complete, user, 1, true, true, false);
      if (aside != null && finished != null) throw new InvalidOperationException("Multiple repair states exist");
      if (live == null && (aside != null || finished != null)) {
        step = "recover";
        if (finished != null) { Rename(finished, home, pending); aside = finished; finished = null; }
      }
      if (live == null) { step = "create"; live = OpenRelative(home, name, user, 2, true, true, true); fresh = true; }
      var security = Read(live);
      if (!OwnerValid(security, user, elevated)) throw new InvalidOperationException("Directory is owned by another account");
      bool valid = OwnerOnly(security, user, elevated);
      if (finished != null) {
        if (!valid) throw new InvalidOperationException("Completed repair has no protected live directory");
        step = "system"; AddSystem(live, user, elevated);
        bool noticePending = HasMarker(live, NoticeMarker, user);
        step = "delete"; Cleanup(finished, System.IO.Path.Combine(path, complete), user); return noticePending ? 0 : -1;
      }
      if (aside == null && valid) { step = "system"; AddSystem(live, user, elevated); return HasMarker(live, NoticeMarker, user) ? 0 : -1; }
      if (aside == null) {
        step = "rename"; Rename(live, home, pending); aside = live; live = null;
        step = "create"; live = OpenRelative(home, name, user, 2, true, true, true);
      } else if (!fresh) {
        step = "restart";
        bool created = valid && HasMarker(live, RepairMarker, user);
        string abandoned = name + ".unprotected-abandoned-" + Guid.NewGuid().ToString("N");
        Rename(live, home, abandoned);
        if (created) Cleanup(live, System.IO.Path.Combine(path, abandoned), user);
        else CleanupWarnings.Add("Unmarked interrupted directory retained: " + System.IO.Path.Combine(path, abandoned));
        live.Dispose();
        live = OpenRelative(home, name, user, 2, true, true, true);
      }
      EnsureMarker(live, RepairMarker, user);
      // The runtime boundary holds executables another principal may have changed while it was unprotected. Copying would launder
      // them into the protected directory, so it starts empty and its contents are rebuilt; the aside is deleted below.
      step = "copy";
      int skipped = name == "${AVE_HOME_RUNTIME_DIRECTORY}" ? 0 : Copy(aside, live, user);
      step = "verify";
      if (!OwnerOnly(Read(live), user, elevated)) throw new InvalidOperationException("Fresh boundary protection failed verification");
      EnsureMarker(live, NoticeMarker, user);
      step = "complete"; Rename(aside, home, complete);
      step = "delete"; Cleanup(aside, System.IO.Path.Combine(path, complete), user);
      return skipped;
    } catch (Exception error) { throw new InvalidOperationException("Directory " + name + " repair step " + step + " failed: " + error.Message, error); }
    finally {
      if (finished != null) finished.Dispose();
      if (aside != null) aside.Dispose();
      if (live != null) live.Dispose();
    }
  }
  private static void Cleanup(SafeFileHandle handle, string path, SecurityIdentifier user) {
    try {
      if (Delete(handle, user)) return;
    } catch (Exception error) { CleanupWarnings.Add("Aside cleanup failed: " + path + ": " + error.Message); return; }
    CleanupWarnings.Add("Aside retained without changing attributes: " + path);
  }
  private static bool HasMarker(SafeFileHandle directory, string name, SecurityIdentifier user) {
    using (var marker = OpenRelative(directory, name, user, 1, false, true, false)) {
      if (marker == null) return false;
      if ((Attributes(marker) & 0x410) != 0) return false;
      return MarkerContentValid(marker);
    }
  }
  private static bool MarkerContentValid(SafeFileHandle marker) {
      using (var stream = new System.IO.FileStream(marker, System.IO.FileAccess.Read)) {
        byte[] expected = System.Text.Encoding.UTF8.GetBytes("ave-home-boundary-v1");
        if (stream.Length != expected.Length) return false;
        foreach (byte value in expected) if (stream.ReadByte() != value) return false;
        return true;
      }
  }
  private static void EnsureMarker(SafeFileHandle directory, string name, SecurityIdentifier user) {
    if (HasMarker(directory, name, user)) return;
    string staged = "." + name + ".migration-" + Guid.NewGuid().ToString("N");
    using (var marker = OpenRelative(directory, staged, user, 2, false, true, false))
    using (var stream = new System.IO.FileStream(marker, System.IO.FileAccess.Write)) {
      byte[] bytes = System.Text.Encoding.UTF8.GetBytes("ave-home-boundary-v1");
      stream.Write(bytes, 0, bytes.Length);
      stream.Flush(true);
      Rename(marker, directory, name);
    }
  }
  public static void AcknowledgeRepair(string path, string name, SecurityIdentifier user, bool elevated) {
    using (var home = OpenHome(path, user, false)) {
      if (home == null || !RootSafe(Read(home), user, elevated, ${WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS})) throw new InvalidOperationException("Notice home protection is unverified");
      using (var boundary = OpenRelative(home, name, user, 1, true, true, true)) {
        if (boundary == null || !OwnerOnly(Read(boundary), user, elevated)) throw new InvalidOperationException("Notice boundary protection is unverified");
        if (!HasMarker(boundary, NoticeMarker, user)) return;
        using (var marker = OpenRelative(boundary, NoticeMarker, user, 1, false, true, false)) {
          if (marker != null && !Delete(marker, user)) throw new InvalidOperationException("Notice acknowledgment failed");
        }
      }
    }
  }
}`;
