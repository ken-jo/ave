import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const BAD_DIGEST = "66524a2350123ab7dfd48c76be86f3e8e371fb2e2acb606cd0e734e9aa455454";

function downloadWithMirrors(...digests: string[]) {
  const result = spawnSync("bash", ["-euc", `
    source .github/scripts/install-macos-libreoffice.sh
    work_dir=$(mktemp -d "\${TMPDIR:-/tmp}/libreoffice-test.XXXXXX")
    trap 'rm -rf "$work_dir"' EXIT
    digests=("$@")

    curl() {
      local output index=0
      while [[ $1 != --output ]]; do shift; done
      output=$2
      [[ \${!#} == "$LIBREOFFICE_URL" ]] || return 99
      if [[ -f "$work_dir/attempt" ]]; then index=$(<"$work_dir/attempt"); fi
      printf '%s' "$((index + 1))" > "$work_dir/attempt"
      printf '%s' "$index" > "$output"
      printf 'https://mirror-%s.example.org/download.dmg' "$((index + 1))"
    }

    shasum() {
      local index digest
      index=$(<"$3")
      digest=\${digests[index]}
      if [[ $digest == match ]]; then digest=$LIBREOFFICE_SHA256; fi
      printf '%s  %s\\n' "$digest" "$3"
    }

    download_verified_dmg "$work_dir/download.dmg"
  `, "download-test", ...digests], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}

it("retries a mismatching mirror and accepts the matching download", () => {
  const result = downloadWithMirrors(BAD_DIGEST, "match");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual([
    `Attempt 1/5 from mirror-1.example.org: SHA-256 ${BAD_DIGEST}`,
    expect.stringMatching(/^Attempt 2\/5 from mirror-2\.example\.org: SHA-256 [a-f0-9]{64}$/),
  ]);
});

it("rejects the download after all four retries mismatch", () => {
  const result = downloadWithMirrors(...Array<string>(5).fill(BAD_DIGEST));
  expect(result.status).toBe(1);
  expect(result.stdout.trim().split("\n")).toEqual(
    Array.from({ length: 5 }, (_, index) =>
      `Attempt ${index + 1}/5 from mirror-${index + 1}.example.org: SHA-256 ${BAD_DIGEST}`,
    ),
  );
  expect(result.stderr).toMatch(/No mirror supplied the expected SHA-256 [a-f0-9]{64} after 5 attempts/);
});
