//! Ordered policy for one fresh request. Raw paths, tool arguments, grants and
//! reviewer prose stay in the host. This endpoint cannot execute a tool.
use serde::Deserialize;

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Surface {
    None,
    Ask,
    Allow,
    Auto,
}
#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Floor {
    None,
    SandboxUnavailable,
    Other,
}
#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Risk {
    Low,
    Medium,
    High,
    Unknown,
}
#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Strict,
    Auto,
    Allow,
}
#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Kind {
    Read,
    Write,
    FileWrite,
    Shell,
    Network,
    Mcp,
    Unsupported,
}

// All observations are mandatory. An omitted negative fact is not evidence.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Evidence {
    #[serde(default)]
    projections: bool,
    kind: Kind,
    mode: Mode,
    surface: Surface,
    floor: Floor,
    risk: Risk,
    admission_denied: bool,
    headless: bool,
    paused: bool,
    reviewed: bool,
    success: bool,
    breaker_open: bool,
    rationale_available: bool,
    external: bool,
    mcp: bool,
    read_hint: bool,
    own_page: bool,
    unattended: bool,
    isolation: bool,
    inside_envelope: bool,
    native_shell: bool,
    network_connection: bool,
    write_path: bool,
    deny: bool,
    ask: bool,
    allow: bool,
    remembered: bool,
    floor_session: bool,
    exact_rule: bool,
    git_rule: bool,
    saved_host: bool,
    ask_granted: bool,
    analysis: bool,
    analysis_text: bool,
    exfiltration: bool,
    secret: bool,
    manual: bool,
    agent_browser: bool,
    routine: bool,
    eligible: bool,
    competing: bool,
    terminal: bool,
    headless_git: bool,
    project_read: bool,
    conversation: bool,
    inside_project: bool,
    checkpoint: bool,
    edit: bool,
    target: bool,
    grant: bool,
    sandbox: bool,
    read_only: bool,
    unproven: bool,
    shell_known: bool,
    destructive: bool,
    escalated: bool,
    ordinary_host: bool,
    verified: bool,
    blocked: bool,
    execution: bool,
    git: bool,
    project_work: bool,
    written_address: bool,
    transfers_by_mode: bool,
}

type Code = &'static str;

impl Evidence {
    fn human(&self, code: Code) -> Code {
        if self.headless { "no-approver" } else { code }
    }

    fn passed(&self) -> bool {
        self.success && !self.breaker_open && matches!(self.risk, Risk::Low | Risk::Medium)
    }

    fn by_mode(&self, reason: Code, reviewed: bool) -> Code {
        if self.exfiltration && self.headless {
            return "no-approver";
        }
        match self.mode {
            Mode::Allow => "allow-mode",
            Mode::Strict => self.human(reason),
            Mode::Auto if self.paused => self.human("automation-paused"),
            Mode::Auto if !reviewed => "review-required",
            Mode::Auto if self.passed() => "reviewer-allow",
            Mode::Auto
                if self.success
                    && !self.breaker_open
                    && self.risk == Risk::High
                    && self.rationale_available =>
            {
                "reviewer-rationale"
            }
            Mode::Auto => self.human("reviewer-human-required"),
        }
    }

    fn surface(&self, reviewed: bool) -> Code {
        if self.headless {
            return "no-approver";
        }
        if self.exfiltration {
            return "exfiltration-guardrail";
        }
        match self.surface {
            Surface::Ask => "user-owned-surface-ask",
            Surface::Allow => "user-owned-surface-allow",
            Surface::Auto if self.paused => "automation-paused",
            Surface::Auto if !reviewed => "user-owned-surface-review",
            Surface::Auto if self.passed() && self.risk == Risk::Low => {
                "user-owned-surface-reviewed"
            }
            Surface::Auto => "user-owned-surface-human-required",
            Surface::None => "agent-browser-tool",
        }
    }

    fn in_folder(&self) -> bool {
        self.mode != Mode::Strict || (!self.headless && !self.unattended && !self.routine)
    }

    fn contained(&self) -> Option<Code> {
        if !self.sandbox || self.escalated {
            return None;
        }
        if self.written_address {
            return Some("written-address");
        }
        if self.unproven || self.destructive {
            return None;
        }
        if self.read_only {
            return Some("read-only-shell");
        }
        (self.in_folder() || self.project_work).then_some("sandboxed-shell")
    }

    fn shell_held(&self) -> bool {
        self.analysis_text || self.exfiltration || self.secret || self.blocked
    }

    fn answers_transfer_by_mode(&self) -> bool {
        self.transfers_by_mode && !self.written_address && self.sandbox && !self.escalated && !self.shell_held()
    }

    fn headless_shell(&self) -> Code {
        if self.shell_held() {
            return "no-approver";
        }
        self.contained().unwrap_or("no-approver")
    }

    fn project_edit(&self) -> Code {
        if !self.target
            || (!self.grant && self.mode != Mode::Allow)
            || self.analysis
            || self.exfiltration
            || self.secret
        {
            return "no-approver";
        }
        if !self.unattended && self.in_folder() && self.inside_project && self.checkpoint {
            return "restorable-write";
        }
        if self.grant {
            "standing-project-write-grant"
        } else {
            "project-write"
        }
    }

    fn unattended(&self) -> Code {
        if self.floor != Floor::None {
            return "forbidden-unattended";
        }
        if !self.isolation {
            return "isolation-unproven";
        }
        if self.ask || self.analysis {
            return "unattended-ask";
        }
        if self.exfiltration {
            return "unattended-exfiltration";
        }
        let shell = self.kind == Kind::Shell;
        if self.surface != Surface::None
            || self.agent_browser
            || self.secret
            || self.manual
            || shell && (!self.sandbox || self.escalated)
        {
            return "forbidden-unattended";
        }
        if !self.inside_envelope {
            return "outside-envelope";
        }
        let transfer = self.answers_transfer_by_mode();
        let contained = self.native_shell && (!transfer || self.mode == Mode::Strict);
        if contained && self.headless_shell() == "no-approver" {
            return "no-approver";
        }
        if self.edit {
            return self.project_edit();
        }
        let review = self.external && !(self.kind == Kind::Network && self.network_connection)
            || if transfer {
                self.mode == Mode::Auto
            } else {
                shell && !contained && (self.unproven || self.destructive)
            };
        if !review {
            return "unattended-envelope";
        }
        if !self.reviewed {
            return "unattended-review";
        }
        if self.paused || !self.passed() {
            "reviewer-denied"
        } else {
            "reviewer-allow"
        }
    }

    fn floor(&self) -> Code {
        let sandbox = self.floor == Floor::SandboxUnavailable
            && !self.ask
            && !self.analysis
            && !self.manual
            && !self.exfiltration;
        let clean = sandbox && !self.competing && !self.secret && !self.paused;
        if clean && (!self.headless || self.surface == Surface::None && !self.agent_browser) {
            if self.git_rule {
                return "git-bash-host-rule";
            }
            if self.headless && self.headless_git {
                return "headless-host-rule-required";
            }
        }
        if self.headless {
            return "no-approver";
        }
        if clean && self.project_read {
            return if self.verified {
                "verified-host-read"
            } else {
                "in-project-read-only"
            };
        }
        if clean && self.conversation {
            return "shell-conversation-allow";
        }
        if sandbox && self.eligible {
            if self.exact_rule {
                let result = self.ordinary(true, self.reviewed);
                if result == "rule-allow" {
                    return "exact-host-rule";
                }
                if self.terminal {
                    return match result {
                        "user-owned-surface-allow" | "user-owned-surface-reviewed" => {
                            "exact-host-rule"
                        }
                        _ => result,
                    };
                }
            }
            if self.floor_session {
                // A session grant answers this floor only. Evaluate the ordinary
                // stages without a reviewer or an implied grant.
                match self.ordinary(self.allow, false) {
                    "shell-approval" | "review-required"
                        if self.kind == Kind::Shell
                            && self.surface == Surface::None
                            && self.shell_known
                            && !self.destructive
                            && !self.escalated
                            && !self.secret
                            && !self.paused =>
                    {
                        return "floor-session-allow";
                    }
                    "no-approver" | "headless-host-rule-required" => return "no-approver",
                    "rule-allow"
                    | "remembered-approval"
                    | "ordinary-read"
                    | "read-only-tool"
                    | "own-extension-page"
                    | "agent-browser-tool"
                    | "allow-mode"
                    | "user-owned-surface-allow"
                    | "standing-project-write-grant"
                    | "project-write"
                    | "restorable-write"
                    | "read-only-shell"
                    | "verified-host-read"
                    | "in-project-read-only"
                    | "shell-conversation-allow" => return "floor-session-allow",
                    _ => {}
                }
            }
        }
        "floor"
    }

    fn ordinary(&self, allowed: bool, reviewed: bool) -> Code {
        if self.manual {
            return self.human("manual-rerun");
        }
        if self.ask {
            if self.headless {
                return "rule-ask-no-approver";
            }
            return if self.ask_granted && !self.exfiltration {
                "ask-rule-conversation-allow"
            } else {
                "rule-ask"
            };
        }
        if self.headless
            && self.ordinary_host
            && self.surface == Surface::None
            && !self.agent_browser
        {
            if self.mode == Mode::Allow
                && self.git
                && !self.analysis
                && !self.exfiltration
                && !self.secret
            {
                return "allow-mode";
            }
            return if self.analysis || !self.saved_host {
                "headless-host-rule-required"
            } else {
                "headless-host-saved-rule"
            };
        }
        if self.headless && self.execution {
            if self.answers_transfer_by_mode() {
                return self.by_mode("shell-approval", reviewed);
            }
            return self.headless_shell();
        }
        if self.analysis {
            if self.surface != Surface::None || self.agent_browser || self.edit {
                return self.human("rule-analysis-ask");
            }
            return self.by_mode("rule-analysis-ask", reviewed);
        }
        if self.surface != Surface::None || self.agent_browser {
            return self.surface(reviewed);
        }
        if self.edit {
            return self.project_edit();
        }
        if allowed {
            return "rule-allow";
        }
        if self.remembered {
            return "remembered-approval";
        }
        if self.exfiltration {
            return self.by_mode("exfiltration-guardrail", reviewed);
        }
        if self.secret {
            return self.by_mode("secret-read", reviewed);
        }
        if self.own_page {
            return "own-extension-page";
        }
        if self.kind == Kind::Mcp || self.mcp {
            return if self.read_hint {
                "read-only-tool"
            } else {
                self.by_mode("external-tool", reviewed)
            };
        }
        match self.kind {
            Kind::Read => "ordinary-read",
            Kind::FileWrite | Kind::Write
                if self.checkpoint && self.inside_project && self.in_folder() =>
            {
                "restorable-write"
            }
            Kind::Write | Kind::FileWrite => self.by_mode("file-write", reviewed),
            Kind::Shell => {
                if let Some(result) = self.contained() {
                    return result;
                }
                if !self.headless {
                    if self.mode != Mode::Allow && self.ordinary_host && self.verified {
                        return "verified-host-read";
                    }
                    if self.project_read {
                        return "in-project-read-only";
                    }
                    if self.conversation {
                        return "shell-conversation-allow";
                    }
                }
                self.by_mode("shell-approval", reviewed)
            }
            Kind::Network => self.by_mode("network-approval", reviewed),
            _ => "unsupported-tool-kind",
        }
    }

    fn verdict(&self) -> Code {
        if self.admission_denied {
            return "admission-denied";
        }
        if self.deny {
            return "rule-deny";
        }
        if self.kind == Kind::Unsupported {
            return "unsupported-tool-kind";
        }
        if self.unattended {
            return self.unattended();
        }
        if self.floor != Floor::None {
            return self.floor();
        }
        self.ordinary(self.allow, self.reviewed)
    }

    fn needs_checkpoint(&self, code: Code) -> bool {
        if self.unattended {
            return match code {
                "standing-project-write-grant" | "project-write" => true,
                "reviewer-allow" | "unattended-envelope" => {
                    self.write_path || self.kind == Kind::FileWrite
                }
                _ => false,
            };
        }
        code == "restorable-write"
    }
}

pub(crate) fn decide(evidence: &str) -> Option<String> {
    if evidence.len() > 2048 {
        return None;
    }
    let facts: Evidence = serde_json::from_str(evidence).ok()?;
    if !facts.projections {
        return Some(facts.code());
    }
    // Ordered projections let synchronous effect boundaries use this one
    // transaction. None grants authority; the host still verifies the exact
    // request and the user's current grant immediately before use.
    let remembered = Evidence {
        remembered: true,
        ..facts
    };
    let manual = Evidence {
        manual: true,
        ..facts
    };
    // The scheduled envelope never permits an unfloored projection, even
    // when the host asks about its own extension storage.
    let ordinary_effect = if facts.unattended {
        facts
    } else {
        Evidence {
            mode: if facts.mode == Mode::Auto {
                Mode::Strict
            } else {
                facts.mode
            },
            floor: Floor::None,
            eligible: false,
            ..facts
        }
    };
    let attended = Evidence {
        headless: false,
        ..facts
    };
    Some(
        [facts, remembered, manual, ordinary_effect, attended]
            .map(|e| e.code())
            .join(","),
    )
}

impl Evidence {
    fn code(&self) -> String {
        let code = self.verdict();
        if self.needs_checkpoint(code) {
            format!("checkpoint-{code}")
        } else {
            code.into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const VALID: &str = include_str!("../tests/policy-evidence.json");
    #[test]
    fn projections_are_explicit_and_preserve_denials() {
        let request = VALID.replace('{', "{\"projections\":true,");
        assert_eq!(
            decide(&request).as_deref(),
            Some("reviewer-allow,remembered-approval,manual-rerun,network-approval,reviewer-allow")
        );
        let blocked = request.replace("\"deny\":false", "\"deny\":true");
        assert_eq!(
            decide(&blocked).as_deref(),
            Some("rule-deny,rule-deny,rule-deny,rule-deny,rule-deny")
        );
    }

    #[test]
    fn project_write_needs_an_in_scope_checkpoint_and_no_stronger_rule() {
        let mut e: Evidence = serde_json::from_str(VALID).unwrap();
        e.kind = Kind::FileWrite;
        e.reviewed = false;
        e.inside_project = true;
        assert_eq!(e.code(), "review-required");
        e.checkpoint = true;
        assert_eq!(e.code(), "checkpoint-restorable-write");
        e.inside_project = false;
        assert_eq!(e.code(), "review-required");
        e.inside_project = true;
        e.deny = true;
        assert_eq!(e.code(), "rule-deny");
    }

    #[test]
    fn session_grant_needs_explicit_shell_facts_when_the_mode_would_ask() {
        let mut e: Evidence = serde_json::from_str(VALID).unwrap();
        e.kind = Kind::Shell;
        e.floor = Floor::SandboxUnavailable;
        e.eligible = true;
        e.floor_session = true;
        for mode in [Mode::Strict, Mode::Auto] {
            e.mode = mode;
            e.shell_known = false;
            e.destructive = false;
            assert_eq!(e.code(), "floor");
            e.shell_known = true;
            assert_eq!(e.code(), "floor-session-allow");
            e.destructive = true;
            assert_eq!(e.code(), "floor");
        }
    }

    #[test]
    fn native_shell_proofs_do_not_override_holds_or_escalation() {
        let mut e: Evidence = serde_json::from_str(VALID).unwrap();
        e.kind = Kind::Shell;
        e.native_shell = true;
        e.shell_known = true;
        e.headless = true;
        e.execution = true;
        e.mode = Mode::Strict;
        e.project_work = true;
        assert_eq!(e.verdict(), "no-approver");
        e.sandbox = true;
        assert_eq!(e.verdict(), "sandboxed-shell");
        e.destructive = true;
        assert_eq!(e.verdict(), "no-approver");
        e.destructive = false;
        e.project_work = false;
        e.written_address = true;
        assert_eq!(e.verdict(), "written-address");
        e.escalated = true;
        assert_eq!(e.verdict(), "no-approver");
        e.escalated = false;
        e.written_address = false;
        e.transfers_by_mode = true;
        e.unproven = true;
        assert_eq!(e.verdict(), "no-approver");
        e.mode = Mode::Auto;
        e.reviewed = false;
        assert_eq!(e.verdict(), "review-required");
        e.blocked = true;
        assert_eq!(e.verdict(), "no-approver");
        e.blocked = false;
        e.mode = Mode::Allow;
        e.deny = true;
        assert_eq!(e.verdict(), "rule-deny");
    }

    #[test]
    fn requires_complete_evidence() {
        assert_eq!(decide(VALID).as_deref(), Some("reviewer-allow"));
        for malformed in [
            VALID.replace("\"admissionDenied\":false,", ""),
            VALID.replace("\"projectWork\":false,", ""),
            VALID.replace("\"writtenAddress\":false,", ""),
            VALID.replace("\"transfersByMode\":false,", ""),
            VALID.replace('{', "{\"extra\":0,"),
            VALID.replace('{', "{\"success\":true,"),
            VALID.replace("\"shellKnown\":false", "\"intent\":false"),
            VALID.replace("medium", "unsafe"),
            VALID.replace("false", "null"),
            format!("{}{}", " ".repeat(2048), VALID),
        ] {
            assert_eq!(decide(&malformed), None);
        }
    }
    #[test]
    fn a_promoted_floor_beats_a_surface_review() {
        let mut e: Evidence = serde_json::from_str(VALID).unwrap();
        e.surface = Surface::Auto;
        assert_eq!(e.verdict(), "user-owned-surface-human-required");
        e.risk = Risk::Low;
        assert_eq!(e.verdict(), "user-owned-surface-reviewed");
        e.floor = Floor::SandboxUnavailable;
        e.eligible = true;
        e.exact_rule = true;
        e.terminal = true;
        assert_eq!(e.verdict(), "exact-host-rule");
        e.floor = Floor::Other;
        assert_eq!(e.verdict(), "floor");
        e.admission_denied = true;
        assert_eq!(e.verdict(), "admission-denied");
    }
    #[test]
    fn unattended_needs_live_isolation_and_envelope_before_review() {
        let mut e: Evidence = serde_json::from_str(VALID).unwrap();
        e.unattended = true;
        e.external = true;
        assert_eq!(e.verdict(), "isolation-unproven");
        e.isolation = true;
        assert_eq!(e.verdict(), "outside-envelope");
        e.inside_envelope = true;
        assert_eq!(e.verdict(), "reviewer-allow");
        e.paused = true;
        assert_eq!(e.verdict(), "reviewer-denied");
        e.ask = true;
        assert_eq!(e.verdict(), "unattended-ask");
        e.deny = true;
        assert_eq!(e.verdict(), "rule-deny");
    }
}
