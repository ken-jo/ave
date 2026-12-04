import { win32 as winPath } from "node:path";
import { describe, expect, it } from "vitest";
import { assertMxcExtensionFilesystemOwnership, assertMxcHolderPrivateDirectories, assertMxcHolderStaging } from "../mxc-filesystem-ownership.js";

const PLUGINS = "C:\\private\\plugins";
const CACHE = `${PLUGINS}\\.cache`;
const GENERATION = `${CACHE}\\sample\\generation`;
const DATA = `${PLUGINS}\\sample\\data`;
const STORAGE = `${PLUGINS}\\sample\\storage`;
const OWNERSHIP = { readRoots: [GENERATION, DATA], writeRoots: [DATA], hostStorageRoots: [STORAGE] };
const BASE = { pluginNamespaceRoots: [PLUGINS, CACHE], ownership: OWNERSHIP };

describe("holder namespace ownership", () => {
  it("allows its captured generation/data while retaining ordinary runtime roots", () => {
    expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE,
      allowRead: [GENERATION, DATA, "C:\\runtime"], allowWrite: [`${DATA}\\records`] })).not.toThrow();
  });

  it.each([PLUGINS, CACHE, "C:\\private", "C:\\", `${PLUGINS}\\another\\data`])("rejects namespace or unrelated-holder grant %s", grant => {
    for (const field of ["allowRead", "allowWrite"] as const) {
      expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, allowRead: [], allowWrite: [], [field]: [grant] })).toThrow(/another holder|outside this holder/);
    }
  });

  it.each([STORAGE, `${STORAGE}\\tokens`, `${PLUGINS}\\sample`])("rejects host storage or its ancestor %s for reads and writes", grant => {
    expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, allowRead: [grant], allowWrite: [] })).toThrow(/host storage/);
    expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, allowRead: [], allowWrite: [grant] })).toThrow(/host storage/);
  });

  it("does not accept requested grants as ownership and prevents generation writes", () => {
    expect(() => assertMxcExtensionFilesystemOwnership({ pluginNamespaceRoots: [PLUGINS], allowRead: [GENERATION], allowWrite: [] })).toThrow(/outside this holder/);
    expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, allowRead: [], allowWrite: [GENERATION] })).toThrow(/outside this holder/);
  });

  it("refuses broad or host-storage-reaching ownership declarations", () => {
    for (const readRoot of [PLUGINS, CACHE, `${PLUGINS}\\sample`, STORAGE]) {
      expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE,
        ownership: { ...OWNERSHIP, readRoots: [readRoot] }, allowRead: [], allowWrite: [] })).toThrow(/ownership reaches/);
    }
  });

  it("compares namespace/storage paths without case sensitivity", () => {
    expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, allowRead: [`${STORAGE.toUpperCase()}\\key`], allowWrite: [] })).toThrow(/host storage/);
  });
});

it("isolates private HOME/temp leaves using captured ownership rather than requested grants", () => {
  const homeRoot = "C:\\private\\sandbox-home";
  const tempRoot = "C:\\private\\sandbox-temp";
  const ownHome = `${homeRoot}\\holder-a`;
  const ownTemp = `${tempRoot}\\holder-a`;
  const captured = { pluginNamespaceRoots: [PLUGINS, homeRoot, tempRoot],
    ownership: { readRoots: [ownHome, ownTemp], writeRoots: [ownHome, ownTemp], hostStorageRoots: [] } };
  expect(() => assertMxcExtensionFilesystemOwnership({ ...captured, allowRead: [ownHome, ownTemp], allowWrite: [ownHome, ownTemp] })).not.toThrow();
  for (const other of [`${homeRoot}\\holder-b`, `${tempRoot}\\holder-b`, homeRoot, tempRoot]) {
    expect(() => assertMxcExtensionFilesystemOwnership({ ...captured, allowRead: [other], allowWrite: [] })).toThrow(/another holder|outside this holder/);
    expect(() => assertMxcExtensionFilesystemOwnership({ ...captured, allowRead: [], allowWrite: [other] })).toThrow(/another holder|outside this holder/);
  }
});

it("binds write grants outside plugin namespaces to the captured write roots too", () => {
  expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, allowRead: [], allowWrite: ["D:\\work"] }))
    .toThrow(/outside this holder's captured write roots/);
  expect(() => assertMxcExtensionFilesystemOwnership({ ...BASE, ownership: { ...OWNERSHIP, writeRoots: [DATA, "D:\\work"] },
    allowRead: [], allowWrite: ["D:\\work\\out"] })).not.toThrow();
});

describe("holder HOME and temp placement", () => {
  const shared = ["C:\\private\\sandbox\\home", "C:\\private\\sandbox\\temp", "C:\\private\\sandbox\\handoff"];
  const staging = "C:\\private\\mxc-staging\\4f1c";
  const ownership = { readRoots: [], writeRoots: [staging], hostStorageRoots: [] };

  it("accepts a dedicated staging tree inside the captured write roots", () => {
    expect(() => assertMxcHolderPrivateDirectories({ home: `${staging}\\home`, temp: `${staging}\\temp`, ownership, sharedPrivateRoots: shared })).not.toThrow();
  });

  it("refuses HOME/temp outside the captured write roots", () => {
    expect(() => assertMxcHolderPrivateDirectories({ home: "D:\\elsewhere\\home", temp: `${staging}\\temp`, ownership, sharedPrivateRoots: shared }))
      .toThrow(/inside this holder's captured write roots/);
  });

  it.each(shared)("refuses HOME/temp below the shared private root %s even when captured as owned", root => {
    const leaf = `${root}\\holder-a`;
    const owned = { ...ownership, writeRoots: [leaf] };
    expect(() => assertMxcHolderPrivateDirectories({ home: leaf, temp: leaf, ownership: owned, sharedPrivateRoots: shared }))
      .toThrow(/dedicated staging tree/);
  });
});

describe("holder staging layout under the Windows runtime root", () => {
  const stagingParent = "C:\\Users\\example\\AppData\\Local\\ai.agent-connector.ave\\mxc-runtime\\staging";
  const S = `${stagingParent}\\0123456789abcdef0123456789abcdef\\w`;

  it("accepts exactly S\\home and S\\temp and returns S", () => {
    expect(assertMxcHolderStaging({ stagingParent, home: `${S}\\home`, temp: `${S}\\temp` })).toBe(S);
  });

  it.each([
    ["the old layout without a write leaf", `${winPath.dirname(S)}\\home`, `${winPath.dirname(S)}\\temp`],
    ["case alias of the same leaf", `${S}\\home`, `${S}\\HOME`],
    ["upper-case home leaf", `${S}\\HOME`, `${S}\\temp`],
    ["dot segment", `${S}\\.`, `${S}\\temp`],
    ["parent segment", `${S}\\..`, `${S}\\temp`],
    ["dot segment inside the path", `${S}\\.\\home`, `${S}\\temp`],
    ["trailing separator", `${S}\\home\\`, `${S}\\temp`],
    ["forward slash", `${S}/home`, `${S}\\temp`],
    ["trailing dot trimmed by Win32", `${S}\\home.`, `${S}\\home`],
    ["trailing space trimmed by Win32", `${S}\\home `, `${S}\\home`],
    ["alternate data stream", `${S}\\home::$DATA`, `${S}\\temp`],
    ["shared HOME and temp", `${S}\\home`, `${S}\\home`],
    ["swapped leaves", `${S}\\temp`, `${S}\\home`],
    ["nested below the leaf", `${S}\\home\\deeper`, `${S}\\temp`],
    ["different staging directories", `${S}\\home`, `${stagingParent}\\fedcba9876543210fedcba9876543210\\w\\temp`],
    ["upper-case id", `${stagingParent}\\0123456789ABCDEF0123456789ABCDEF\\w\\home`, `${stagingParent}\\0123456789ABCDEF0123456789ABCDEF\\w\\temp`],
    ["plugin-named id", `${stagingParent}\\native-probe\\home`, `${stagingParent}\\native-probe\\temp`],
    ["under the Ave home", `C:\\Users\\example\\.ave\\mxc-staging\\0123456789abcdef0123456789abcdef\\home`, `C:\\Users\\example\\.ave\\mxc-staging\\0123456789abcdef0123456789abcdef\\temp`],
  ])("refuses %s", (_label, home, temp) => {
    expect(() => assertMxcHolderStaging({ stagingParent, home, temp })).toThrow(/runtime-root/u);
  });
});

describe("holder staging layout under a runtime root outside the Ave home", () => {
  const stagingParent = "/home/example/.cache/ai.agent-connector.ave/mxc-runtime/staging";
  const S = `${stagingParent}/0123456789abcdef0123456789abcdef`;

  it("accepts exactly S/home and S/temp and returns S", () => {
    expect(assertMxcHolderStaging({ stagingParent, home: `${S}/home`, temp: `${S}/temp` })).toBe(S);
  });

  it.each([
    ["upper-case home leaf", `${S}/HOME`, `${S}/temp`],
    ["parent segment", `${S}/..`, `${S}/temp`],
    ["home below another home", `${S}/home/me/home`, `${S}/temp`],
    ["doubled separator", `${S}//home`, `${S}/temp`],
    ["trailing separator", `${S}/home/`, `${S}/temp`],
    ["shared HOME and temp", `${S}/home`, `${S}/home`],
    ["nested below the leaf", `${S}/home/tester`, `${S}/temp`],
    ["different staging directories", `${S}/home`, `${stagingParent}/fedcba9876543210fedcba9876543210/temp`],
    ["plugin-named id", `${stagingParent}/native-probe/home`, `${stagingParent}/native-probe/temp`],
    ["under the Ave home", "/home/example/.ave/mxc-staging/0123456789abcdef0123456789abcdef/home", "/home/example/.ave/mxc-staging/0123456789abcdef0123456789abcdef/temp"],
  ])("refuses %s", (_label, home, temp) => {
    expect(() => assertMxcHolderStaging({ stagingParent, home, temp })).toThrow(/runtime-root/u);
  });
});
