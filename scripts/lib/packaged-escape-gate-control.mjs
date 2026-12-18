import { spawn } from "node:child_process";
import { connect } from "node:net";

const {
  AVE_GATE_CONTROL_PORT,
  AVE_GATE_CONTROL_TOKEN,
  AVE_GATE_EXECUTABLE,
  AVE_GATE_NODE,
  AVE_GATE_WRAPPER,
  ...env
} = process.env;
const owner = connect({ host: "127.0.0.1", port: Number(AVE_GATE_CONTROL_PORT) });
let control;

// The detached launcher is the group leader. Only it signals the group,
// while the PID used as its group ID still belongs to this launcher.
function stop() {
  if (control) process.kill(-process.pid, "SIGKILL");
  else process.exit(1);
}

// An independently started wrapper must never launch the executable.
process.kill(-process.pid, 0);
owner.once("connect", () => owner.write(AVE_GATE_CONTROL_TOKEN));
owner.once("data", (ack) => {
  if (ack.toString() !== "1") return stop();
  control = spawn(AVE_GATE_EXECUTABLE, process.argv.slice(2), { env, stdio: "inherit" });
  control.once("error", stop);
  control.once("exit", stop);
});
owner.once("end", stop);
owner.once("close", stop);
owner.on("error", stop);
