// Approval binds an opaque record key to a hash of caller-selected material; bundled resources may be part of that material. Any mismatch or legacy
// unhashed record requires a new answer. Only MCP server skills use it; records of other skills are ignored.
import { resolve } from "node:path";
import { aveHome } from "../shared/ave-home.js";
import { withInProcessFileQueue } from "../lib/with-file-lock.js";
import { prepareAuthorityFileDirectory, readStoredJson, writeAuthorityFileAtomicAtPath } from "./storage/feature-namespace.js";
import { commitApprovalFile, type ApprovalPersistenceGuard } from "../permissions/approval-persistence-guard.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { isRecord, isStringArray } from "../shared/is-record.js";

interface SkillApprovalRecord {
  // Record key from the caller — `<skill selector>#mcp-execution`.
  name: string;
  // Hash of the approval material bound to that key.
  sha256: string;
  approvedAt: string;
}

interface SkillApprovalsFile {
  version: 2;
  approvedSkills: SkillApprovalRecord[];
}

const FEATURE_ID = "skills";
const FILE_NAME = "approvals.json";

const defaultPath = (): string => resolve(aveHome(), FEATURE_ID, FILE_NAME);

// Hash exact approval bytes, including whitespace; callers may supply bundled-resource material rather than a body.
export function hashSkillMaterial(material: string): string {
  return sha256Hex(material);
}

function emptyApprovalsFile(): SkillApprovalsFile {
  return { version: 2, approvedSkills: [] };
}

function isApprovalsFile(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw.version === 1) return isStringArray(raw.approvedSkills);
  return raw.version === 2 && Array.isArray(raw.approvedSkills) && raw.approvedSkills.every((record) =>
    isRecord(record) && typeof record.name === "string" && typeof record.approvedAt === "string"
    && (record.sha256 === undefined || (typeof record.sha256 === "string" && /^[a-f0-9]{64}$/.test(record.sha256))));
}

// Use random exclusive staging and fsync so planted predictable symlinks cannot redirect approval writes.
async function writeAtomic(filePath: string, data: SkillApprovalsFile): Promise<void> {
  await writeAuthorityFileAtomicAtPath(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export class SkillApprovalsStore {
  private readonly filePath: string;

  constructor(filePath: string = defaultPath()) {
    this.filePath = filePath;
  }

  private read(): Promise<SkillApprovalsFile> {
    return readStoredJson<SkillApprovalsFile>(this.filePath, emptyApprovalsFile, (parsed) => {
      // Valid legacy files and unhashed v2 records require fresh approval.
      const file = parsed as SkillApprovalsFile;
      if (file.version !== 2) return emptyApprovalsFile();
      return { version: 2, approvedSkills: file.approvedSkills.filter((r) => r.sha256 !== undefined) };
    }, { authority: true, policy: "block", blockedNotice: "skills", validate: isApprovalsFile });
  }

  async load(): Promise<void> {
    await this.read();
  }

  // Approved iff (record key, hash of current material) matches a stored pair. Any change to the material invalidates the approval — this returns false
  // and the caller (skill-load) re-prompts via ApprovalGate.
  async isApproved(recordKey: string, currentMaterial: string): Promise<boolean> {
    // A grant read before a trust change or file replacement must not authorize a new load.
    const file = await this.read();
    const recordedHash = file.approvedSkills.findLast((r) => r.name === recordKey)?.sha256;
    if (!recordedHash) return false;
    return recordedHash === hashSkillMaterial(currentMaterial);
  }

  // Bind current material to the same caller-derived key used by isApproved; mismatched derivation would re-prompt forever.
  async approve(recordKey: string, currentMaterial: string, authority?: ApprovalPersistenceGuard): Promise<void> {
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const newHash = hashSkillMaterial(currentMaterial);
      const existing = file.approvedSkills.find((r) => r.name === recordKey);
      if (existing) {
        existing.sha256 = newHash;
        existing.approvedAt = new Date().toISOString();
      } else {
        file.approvedSkills.push({
          name: recordKey,
          sha256: newHash,
          approvedAt: new Date().toISOString(),
        });
      }
      if (authority) {
        await prepareAuthorityFileDirectory(this.filePath);
        await commitApprovalFile(this.filePath, `${JSON.stringify(file, null, 2)}\n`, authority);
      } else {
        await writeAtomic(this.filePath, file);
      }
    });
  }
}
