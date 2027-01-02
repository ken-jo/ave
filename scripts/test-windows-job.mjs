import assert from "node:assert/strict";
import { windowsPowerShellEnv } from "./lib/windows-powershell-env.mjs";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { verifyWindowsJobReceipt, windowsJobSourceFiles } from "./lib/windows-job-build.mjs";

if (process.platform !== "win32") throw new Error("This test requires Windows");
const helper = resolve(`resources/windows-job/${process.arch}/ave-job.exe`);
const failureHelper = resolve(`resources/windows-job/${process.arch}/ave-job-failure.exe`);
const queryFailureHelper = resolve(`resources/windows-job/${process.arch}/ave-job-query-failure.exe`);
const policyReaderHelper = resolve(`resources/windows-job/${process.arch}/ave-job-policy-reader-test.exe`);
const tokenCapabilitiesFixture = resolve(`resources/windows-job/${process.arch}/ave-job-token-capabilities-fixture.exe`);
const pathKindHelper = resolve(`resources/windows-path-kind/${process.arch}/ave-path-kind.exe`);
const directory = mkdtempSync(join(tmpdir(), "ave job test "));
const fixture = join(directory, "child fixture.cjs");
writeFileSync(fixture, `const {spawn}=require('node:child_process');
if(process.argv[2]==='leaf'){console.log(process.pid);setInterval(()=>{},1000)}
else {
  // Keep the leaf alive after the root exits so the launcher owns its cleanup.
  const child = spawn(process.execPath, [__filename, 'leaf'], {
    detached: true, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  child.stdout.once('data', data => {
    process.stdout.write(data);
    if (process.argv[2] === 'root-exit') process.exit(23);
    if (process.argv[2] === 'root-exit-zero') process.exit(0);
  });
  setInterval(() => {}, 1000);
}`);
function launch(exe, args, binary = helper, receipt, env = process.env) {
  const prefix = receipt === undefined ? [] : ['--receipt', receipt];
  const child = spawn(binary, [...prefix, exe, ...args], { cwd: directory, env, stdio: ['pipe','pipe','pipe'], windowsHide:true });
  track(child);
  let stdout='', stderr='';
  child.stdout.on('data', data=>{stdout+=data}); child.stderr.on('data',data=>{stderr+=data});
  const done = once(child,'close').then(([code])=>({code,stdout,stderr}));
  child.on('error',()=>{});
  return {child,done};
}
// Leave room for both five-second launcher waits and the close event.
const STRICT_CLOSE_TIMEOUT_MS = 15_000;
async function deadline(promise, timeoutMs = 10_000) {
  let timer;
  try { return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Timed out')),timeoutMs)})]); }
  finally {clearTimeout(timer)}
}
async function gone(pid) {
  for(let i=0;i<100;i++) {
    try { process.kill(pid,0) } catch(error) { if(error.code==='ESRCH')return; throw error }
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error(`Owned descendant ${pid} survived`);
}
const active=[];
function track(child) {
  active.push({ child, closed: new Promise(resolve => child.once('close', resolve)) });
}
try {
  const runDirect = async (binary, args) => {
    const child = spawn(binary, args, { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    track(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const [code] = await deadline(once(child, 'close'));
    return { code, stdout, stderr };
  };
  // A standard token never reaches the capabilities query, with or without extra arguments.
  for (const args of [['--mxc-token-capabilities'], ['--mxc-token-capabilities', 'extra']]) {
    assert.deepEqual(await runDirect(helper, args), { code: 125, stdout: '', stderr: '' }, args.join(' '));
  }
  assert.ok(existsSync(tokenCapabilitiesFixture), 'Run build-windows-job.mjs --token-capabilities-fixture before this suite');
  assert.deepEqual(await runDirect(tokenCapabilitiesFixture, []), { code: 0, stderr: '', stdout: [
    'empty []',
    'one ["S-1-15-3-1"]',
    'many ["S-1-15-3-1","S-1-15-3-3","S-1-15-3-1024-1-2-3-4-5-6-7"]',
    'null-sid ERR',
    'invalid-sid ERR',
    'short ERR',
    'truncated ERR',
    'count-overflow ERR',
    'route token argc=2 appcontainer=1 token-capabilities',
    'route token argc=2 appcontainer=0 refused-125',
    'route token argc=2 appcontainer=failed refused-125',
    'route token argc=2 appcontainer=2 refused-125',
    'route token argc=1 appcontainer=1 refused-125',
    'route token argc=3 appcontainer=1 refused-125',
    'route other argc=2 appcontainer=1 refused-126',
    'route other argc=4 appcontainer=1 refused-126',
    'route other argc=4 appcontainer=failed refused-126',
    'route other argc=4 appcontainer=0 host',
    '',
  ].join('\n') });
  console.log('PASS token capabilities refuse a standard token and parse synthetic TOKEN_GROUPS');

  const startExtension = (args) => {
    const child = spawn(helper, ['--extension-stdio-v2', process.execPath, '-e', ...args],
      { cwd: directory, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true });
    track(child);
    return child;
  };
  const readyRecord = Buffer.from('41564a31030000000000000000000000', 'hex');
  const neverStarted = join(directory, 'revoked target started');
  const revoked = startExtension(['require("node:fs").writeFileSync(process.argv[1], "started");', neverStarted]);
  const revokedClosed = once(revoked, 'close');
  const revokedReports = [];
  revoked.stdio[4].on('data', data => revokedReports.push(data));
  assert.deepEqual((await deadline(once(revoked.stdio[4], 'data')))[0], readyRecord);
  revoked.stdin.end();
  assert.equal((await deadline(revokedClosed))[0], 125);
  assert.deepEqual(Buffer.concat(revokedReports), Buffer.concat([
    readyRecord, Buffer.from('41564a3102000000000000007d000000', 'hex'),
  ]));
  assert.equal(existsSync(neverStarted), false);
  console.log('PASS closing the owner pipe after readiness prevents target creation');

  const extension = startExtension([
    'process.stdin.once("data", data => { process.stdout.write(data); process.stdin.resume(); });'],
  );
  const extensionClosed = once(extension, 'close');
  const reports = [];
  extension.stdio[4].on('data', data => reports.push(data));
  assert.deepEqual((await deadline(once(extension.stdio[4], 'data')))[0], readyRecord);
  extension.stdin.write('AVJC');
  const echoed = once(extension.stdout, 'data');
  extension.stdio[3].write('extension stdio');
  assert.equal(String((await deadline(echoed))[0]), 'extension stdio');
  extension.stdin.end();
  assert.equal((await deadline(extensionClosed))[0], 130);
  const report = Buffer.concat(reports).subarray(readyRecord.length);
  assert.equal(report.length, 32);
  assert.equal(report.toString('ascii', 0, 4), 'AVJ1');
  assert.equal(report.readUInt32LE(4), 1);
  assert.ok(report.readUInt32LE(8) > 0);
  assert.equal(report.toString('ascii', 16, 20), 'AVJ1');
  assert.equal(report.readUInt32LE(20), 2);
  assert.equal(report.readUInt32LE(24), report.readUInt32LE(8));
  assert.equal(report.readUInt32LE(28), 130);
  console.log('PASS extension target stdio and verified owner-exit teardown');

  // The outer launcher owns the fixture job. Its Node child gives the holder
  // three pipes and transports the binary startup record without decoding it.
  mkdirSync(join(directory, 'home'));
  mkdirSync(join(directory, 'temp'));
  const holderFixture = join(directory, 'holder fixture.cjs');
  writeFileSync(holderFixture, `
const { spawnSync } = require('node:child_process');
const [binary, ...args] = process.argv.slice(2);
const result = spawnSync(binary, ['--mxc-holder', ...args], { windowsHide: true, timeout: 5000 });
if (result.error) throw result.error;
process.stdout.write(JSON.stringify({ code: result.status, record: result.stderr.toString('hex') }));
`);
  const holderEnv = {
    ...process.env, HOME: join(directory, 'home'), TMPDIR: join(directory, 'temp'),
    AVE_TEST_POLICY_FAULT: '',
  };
  async function runHolder(binary, args, env = holderEnv) {
    const result = await deadline(launch(process.execPath, [holderFixture, binary, ...args], helper, undefined, env).done);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function startupRecord(code, error) {
    const record = Buffer.alloc(12);
    record.write('AVEMXC01');
    record.writeUInt32LE(error, 8);
    return { code, record: record.toString('hex') };
  }

  const cmd = join(directory, 'command shell.exe');
  copyFileSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'), cmd);
  const node = process.execPath;
  assert.ok(existsSync(pathKindHelper), "Build the Windows path helper before running this suite");
  const [cmdIdentity, nodeIdentity] = JSON.parse(execFileSync(pathKindHelper, ['--pin', cmd, node], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  })).map(({ volumeSerial, fileId }) => {
    assert.ok(volumeSerial && fileId, 'Expected the native fixture file identity');
    const volume = Buffer.alloc(8);
    volume.writeBigUInt64LE(BigInt(volumeSerial));
    return volume.toString('hex') + Buffer.from(fileId.replace(/^0x/iu, '').padStart(32, '0'), 'hex').reverse().toString('hex');
  });
  assert.notEqual(cmdIdentity, nodeIdentity);

  const cmdMarker = 'cmd-holder-marker.txt';
  const nodeMarker = 'node-holder-marker.txt';
  const cmdWorkload = [cmd, '/d', '/c', 'echo', `started>${cmdMarker}`, '&', 'exit', '/b', '37'];
  const nodeWorkload = [node, '-e',
    'require("node:fs").writeFileSync(process.argv[1], "started");process.exit(37)', nodeMarker];
  const ERROR_FILE_INVALID = 1006;
  const ERROR_INVALID_PARAMETER = 87;
  const ERROR_FILE_NOT_FOUND = 2;
  assert.ok(existsSync(policyReaderHelper), 'Run build-windows-job.mjs --policy-reader-fixture before this suite');
  for (const [name, identity, otherIdentity, workload, marker, decoy] of [
    ['cmd.exe', cmdIdentity, nodeIdentity, cmdWorkload, cmdMarker, node],
    ['Node executable', nodeIdentity, cmdIdentity, nodeWorkload, nodeMarker, cmd],
  ]) {
    assert.deepEqual(await runHolder(helper, ['--image-id', identity, ...workload]), startupRecord(37, 0));
    assert.equal(readFileSync(join(directory, marker), 'utf8').trim(), 'started');
    rmSync(join(directory, marker));
    console.log(`PASS MXC holder resumes ${name} with a matching image identity`);

    assert.deepEqual(await runHolder(helper, ['--image-id', otherIdentity, ...workload]), startupRecord(125, ERROR_FILE_INVALID));
    assert.equal(existsSync(join(directory, marker)), false);
    console.log(`PASS MXC holder terminates ${name} with a mismatching image identity before it runs`);

    const matchingArgs = ['--image-id', identity, ...workload];
    assert.deepEqual(await runHolder(policyReaderHelper, matchingArgs, {
      ...holderEnv, AVE_TEST_POLICY_FAULT: 'mapped image query',
    }), startupRecord(125, ERROR_FILE_INVALID));
    assert.equal(existsSync(join(directory, marker)), false);
    console.log(`PASS MXC holder terminates ${name} on an identity query failure before it runs`);

    // A same-file substitution confirms the fixture can open the supplied path and bind its handle.
    const bindingEnv = { ...holderEnv, AVE_TEST_POLICY_FAULT: 'mapped image binding' };
    assert.deepEqual(await runHolder(policyReaderHelper, matchingArgs, {
      ...bindingEnv, AVE_TEST_MAPPED_IMAGE_DECOY: workload[0],
    }), startupRecord(37, 0));
    assert.equal(readFileSync(join(directory, marker), 'utf8').trim(), 'started');
    rmSync(join(directory, marker));

    assert.deepEqual(await runHolder(policyReaderHelper, matchingArgs, {
      ...bindingEnv, AVE_TEST_MAPPED_IMAGE_DECOY: decoy,
    }), startupRecord(125, ERROR_FILE_INVALID));
    assert.equal(existsSync(join(directory, marker)), false);
    console.log(`PASS MXC holder terminates ${name} on an image section mismatch before it runs`);
  }

  // A valid token reaches CreateProcessW for this absent path. Every malformed
  // variant must instead report ERROR_INVALID_PARAMETER before that lookup.
  const missingImage = join(directory, 'missing-workload.exe');
  assert.deepEqual(await runHolder(helper, ['--image-id', cmdIdentity, missingImage]), startupRecord(125, ERROR_FILE_NOT_FOUND));
  for (const args of [[], ['--image-id'], ...['a'.repeat(47), 'a'.repeat(49), 'A'.repeat(48), 'g'.repeat(48)]
    .map(identity => ['--image-id', identity])]) {
    assert.deepEqual(await runHolder(helper, [...args, missingImage]), startupRecord(125, ERROR_INVALID_PARAMETER));
  }
  console.log('PASS MXC holder rejects malformed or missing image identity before process creation');

  // A held run's verdict goes to fd 4; refusals before the job report unconfirmed and run nothing.
  async function runHeld(binary, args, env = process.env) {
    const child = spawn(binary, ['--hold', ...args], { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true });
    track(child);
    let stdout = '', stderr = '', verdict = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.stdio[4].on('data', data => { verdict += data; });
    const [code] = await deadline(once(child, 'close'));
    return { code, stdout, stderr, verdict };
  }
  const heldMarker = join(directory, 'held-must-not-run');
  const heldWorkload = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(heldMarker)},'ran')`];
  for (const pipe of ['\\\\.\\pipe\\ave-policy', '\\\\.\\PiPe\\ave-policy']) {
    assert.deepEqual(await runHeld(helper, [...heldWorkload, '--config', pipe]), { code: 125, stdout: '', stderr: '', verdict: 'AVJ1 unconfirmed\n' });
  }
  assert.equal(existsSync(heldMarker), false);
  console.log('PASS legacy hold refuses a pipe-backed policy in any letter case');
  assert.deepEqual(await runHeld(policyReaderHelper, heldWorkload, { ...process.env, AVE_TEST_POLICY_FAULT: 'panic in deadline' }),
    { code: 125, stdout: '', stderr: '', verdict: 'AVJ1 unconfirmed\n' });
  assert.equal(existsSync(heldMarker), false);
  console.log('PASS a panic in a deadline thread ends the held run unconfirmed');
  for (const exe of ['node.exe', 'relative\\node.exe', '\\rooted\\node.exe']) {
    const relative = await deadline(launch(exe, ['-e', `require('fs').writeFileSync(${JSON.stringify(heldMarker)},'ran')`]).done);
    assert.equal(relative.code, 125);
    assert.match(relative.stderr, /requires an absolute executable path/);
  }
  assert.equal(existsSync(heldMarker), false);
  console.log('PASS non-absolute executable never runs');

  // The builder resolves its checkout from its own location, so a copy of the hashed sources builds here.
  const repository = fileURLToPath(new URL('../', import.meta.url));
  const buildRoot = join(directory, '검증 %TEST% path');
  for (const file of windowsJobSourceFiles(repository)) {
    mkdirSync(dirname(join(buildRoot, file)), { recursive: true });
    copyFileSync(join(repository, file), join(buildRoot, file));
  }
  // Accepted limit: rust-lld treats every '%' in its output path as a temp-name placeholder, so the
  // build's staging TEMP may not contain '%'; the checkout, outputs and execution stay under it.
  const buildTemp = join(directory, '검증 staging temp');
  mkdirSync(buildTemp);
  const build = () => execFileSync(process.execPath, [join(buildRoot, 'scripts/build-windows-job.mjs'), '--arch', process.arch], {
    env: { ...process.env, TEST: 'must-not-expand', TMP: buildTemp, TEMP: buildTemp, TMPDIR: buildTemp },
    encoding: 'utf8', windowsHide: true,
  });
  build();
  const pathHelper = join(buildRoot, `resources/windows-job/${process.arch}/ave-job.exe`);
  const firstHash = createHash('sha256').update(readFileSync(pathHelper)).digest('hex');
  build();
  assert.equal(createHash('sha256').update(readFileSync(pathHelper)).digest('hex'), firstHash);
  assert.equal(verifyWindowsJobReceipt(buildRoot, process.arch).sha256, firstHash);
  const pathRun = await deadline(launch(process.execPath, ['-e', 'process.stdout.write("literal-path-ok");process.exit(19)'], pathHelper).done);
  assert.equal(pathRun.code, 19); assert.equal(pathRun.stdout, 'literal-path-ok');
  console.log('PASS reproducible native build and execution from Unicode, spaces, and literal percent path');
  const spacedHelper=join(directory,'launcher with spaces.exe');
  copyFileSync(helper,spacedHelper);
  const spaced=await deadline(launch(process.execPath,['-e','process.stdout.write("ok")'],spacedHelper).done);
  assert.equal(spaced.code,0);assert.equal(spaced.stdout,'ok');
  console.log('PASS helper executable path with spaces');
  const args=['hello world','a"b','C:\\space path\\','', '한국어'];
  let run=launch(process.execPath,['-e','process.stdout.write(JSON.stringify(process.argv.slice(1)));process.stderr.write("err");process.exit(17)',...args]);
  let result=await deadline(run.done);
  assert.equal(result.code,17);assert.deepEqual(JSON.parse(result.stdout),args);assert.equal(result.stderr,'err');
  console.log('PASS stdout/stderr, exit code, spaces, quotes, backslashes, empty and Unicode arguments');
  run=launch(process.execPath,['-e','process.stdin.on("data",()=>process.exit(9));process.stdin.on("end",()=>process.exit(0));process.stdin.resume()']);
  assert.equal((await deadline(run.done)).code,0);
  console.log('PASS command stdin is NUL');
  const bash = 'C:/Program Files/Git/bin/bash.exe';
  assert.ok(existsSync(bash), 'Native test requires the configured Bash executable');
  run=launch(bash,['-c', `printf '%s\\n' 'space value' 'quote"value' 'C:\\trailing\\'`]);
  result=await deadline(run.done);assert.equal(result.code,0);assert.equal(result.stdout,'space value\nquote"value\nC:\\trailing\\\n');
  console.log('PASS actual Bash command quoting');
  for(const mode of ['root-exit','kill-helper','owner-eof']) {
    run=launch(process.execPath,[fixture,mode]);
    const [output]=await deadline(once(run.child.stdout,'data'));
    const pid=Number(output.toString().trim());assert.ok(pid>0);
    if(mode==='kill-helper')run.child.kill();
    if(mode==='owner-eof')run.child.stdin.end();
    result=await deadline(run.done);await gone(pid);
    if(mode==='root-exit')assert.equal(result.code,23);
    if(mode==='owner-eof')assert.equal(result.code,130);
    console.log(`PASS ${mode} terminates descendant`);
  }
  const owner=join(directory,'owner.cjs');
  writeFileSync(owner,`const{spawn}=require('node:child_process');const c=spawn(${JSON.stringify(helper)},[process.execPath,${JSON.stringify(fixture)},'wait'],{stdio:['pipe','pipe','inherit']});c.stdout.once('data',d=>{process.stdout.write(d);process.exit(0)})`);
  const parent=spawn(process.execPath,[owner],{stdio:['ignore','pipe','pipe']});
  track(parent);
  const [output]=await deadline(once(parent.stdout,'data'));await deadline(once(parent,'close'));await gone(Number(output.toString().trim()));
  console.log('PASS actual owner process exit terminates descendant');
  writeFileSync(owner,`const{spawn}=require('node:child_process');const c=spawn(${JSON.stringify(helper)},[process.execPath,${JSON.stringify(fixture)},'wait'],{stdio:['pipe','pipe','inherit']});c.stdout.once('data',d=>process.stdout.write(d));setInterval(()=>{},1000)`);
  const killedOwner=spawn(process.execPath,[owner],{stdio:['ignore','pipe','pipe']});
  track(killedOwner);
  const killedOwnerDone=once(killedOwner,'close');
  const [killedOutput]=await deadline(once(killedOwner.stdout,'data'));
  killedOwner.kill();await deadline(killedOwnerDone);await gone(Number(killedOutput.toString().trim()));
  console.log('PASS forced owner termination closes lifetime pipe and kills descendant');
  assert.ok(existsSync(failureHelper),'Run build-windows-job.mjs --failure-fixture before this suite');
  const marker=join(directory,'must-not-exist');
  run=launch(process.execPath,['-e',`require('fs').writeFileSync(${JSON.stringify(marker)},'ran')`],failureHelper);
  result=await deadline(run.done);assert.equal(result.code,125);assert.equal(existsSync(marker),false);assert.match(result.stderr,/failed/);
  console.log('PASS job assignment failure never runs command');
  // The CI wrapper registers each receipt before launch; the launcher only appends the verdict.
  const registered='example-1\n1:2:3\n';
  for(const mode of ['root-exit','owner-eof']) {
    const receipt=join(directory,`${mode}.receipt`);
    writeFileSync(receipt,registered);
    run=launch(process.execPath,[fixture,mode],helper,receipt);
    const [output]=await deadline(once(run.child.stdout,'data'));
    const pid=Number(output.toString().trim());assert.ok(pid>0);
    if(mode==='owner-eof'){assert.equal(readFileSync(receipt,'utf8'),registered);run.child.stdin.end();}
    result=await deadline(run.done);
    assert.equal(result.code,mode==='root-exit'?23:130);assert.equal(readFileSync(receipt,'utf8'),`${registered}0`);
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    console.log(`PASS ${mode} receipt proves the closed job is empty`);
  }
  const strictEnv = { ...process.env, AVE_CI_REQUIRE_EMPTY_JOB: '1' };
  const cleanReceipt = join(directory, 'clean-exit.receipt');
  writeFileSync(cleanReceipt, registered);
  result = await deadline(launch(process.execPath, ['-e', ''], helper, cleanReceipt, strictEnv).done, STRICT_CLOSE_TIMEOUT_MS);
  assert.equal(result.code, 0);
  assert.equal(readFileSync(cleanReceipt, 'utf8'), `${registered}0`);
  const leftoverReceipt = join(directory, 'leftover.receipt');
  writeFileSync(leftoverReceipt, registered);
  run = launch(process.execPath, [fixture, 'root-exit-zero'], helper, leftoverReceipt, strictEnv);
  const [leftoverOutput] = await deadline(once(run.child.stdout, 'data'));
  result = await deadline(run.done, STRICT_CLOSE_TIMEOUT_MS);
  assert.equal(result.code, 125);
  const [timeout, ...images] = result.stderr.trimEnd().split(/\r?\n/u);
  assert.ok(/^Windows job launcher: \d+ job processes did not exit$/u.test(timeout));
  const leafName = process.execPath.split(/[\\/]/u).at(-1).toLowerCase();
  assert.ok(images.some(line => line.toLowerCase() === `windows job launcher: remaining image ${leafName}`));
  assert.ok(images.length <= 8);
  assert.ok(images.every(line => /^Windows job launcher: remaining image [a-z0-9._+ -]{1,124}\.exe$/iu.test(line)));
  await gone(Number(leftoverOutput.toString().trim()));
  assert.equal(readFileSync(leftoverReceipt, 'utf8'), `${registered}0`);
  console.log('PASS strict receipt requires natural exit and proves cleanup on failure');
  assert.ok(existsSync(queryFailureHelper),'Run build-windows-job.mjs --query-failure-fixture before this suite');
  const unqueried=join(directory,'unqueried.receipt');
  writeFileSync(unqueried,registered);
  run=launch(process.execPath,[fixture,'root-exit'],queryFailureHelper,unqueried);
  const [unqueriedOutput]=await deadline(once(run.child.stdout,'data'));
  result=await deadline(run.done);await gone(Number(unqueriedOutput.toString().trim()));
  assert.equal(result.code,125);assert.match(result.stderr,/QueryInformationJobObject failed/);assert.equal(readFileSync(unqueried,'utf8'),registered);
  console.log('PASS job query failure appends no verdict');
  const missing=join(directory,'missing.receipt');
  for(const receipt of [missing,'relative.receipt']) {
    run=launch(process.execPath,['-e',`require('fs').writeFileSync(${JSON.stringify(marker)},'ran')`],helper,receipt);
    result=await deadline(run.done);assert.equal(result.code,125);assert.equal(existsSync(marker),false);
  }
  assert.equal(existsSync(missing),false);
  console.log('PASS missing or relative receipt never runs command');
  const elapsed=[];
  for(let i=0;i<15;i++){const start=performance.now();await deadline(launch(process.execPath,['-e','']).done);elapsed.push(performance.now()-start);}
  const direct=[];
  for(let i=0;i<15;i++){const start=performance.now();await once(spawn(process.execPath,['-e',''],{stdio:'ignore'}),'close');direct.push(performance.now()-start);}
  run=launch(process.execPath,['-e','setInterval(()=>{},1000)']);
  const rss=execFileSync('powershell.exe',['-NoProfile','-Command',`(Get-Process -Id ${run.child.pid}).WorkingSet64`],{encoding:'utf8',env:windowsPowerShellEnv()}).trim();
  run.child.stdin.end();await deadline(run.done);
  const median=values=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
  console.log(JSON.stringify({helperMedianMs:median(elapsed),directMedianMs:median(direct),helperWorkingSetBytes:Number(rss)}));
} finally {
  await Promise.all(active.map(async ({ child, closed }) => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }));
  rmSync(directory,{recursive:true,force:true});
}
