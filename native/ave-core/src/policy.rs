//! Final verdict for one previously issued review. The client retains the actual
//! command, path, rule text and single-use request. Nothing here can run a tool.
use serde::Deserialize;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Surface {
    None,
    Ask,
    Allow,
    Auto,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Floor {
    None,
    SandboxUnavailable,
    Other,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Risk {
    Low,
    Medium,
    High,
    Unknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Evidence {
    admission_denied: bool,
    headless: bool,
    floor: Floor,
    exact_host_terminal: bool,
    surface: Surface,
    paused: bool,
    success: bool,
    breaker_open: bool,
    risk: Risk,
    rationale_available: bool,
}

impl Evidence {
    fn human(&self, code: &'static str) -> &'static str {
        if self.headless { "no-approver" } else { code }
    }

    fn verdict(&self) -> &'static str {
        if self.admission_denied {
            return "admission-denied";
        }
        // A host terminal can be in review behind an exact, saved host rule.
        // A different floor appearing during review takes precedence over it.
        let exact = self.floor == Floor::SandboxUnavailable
            && self.exact_host_terminal
            && self.surface != Surface::None;
        if self.floor != Floor::None && !exact {
            return self.human("floor");
        }
        let passed = self.success && !self.breaker_open;
        if self.surface != Surface::None {
            return match self.surface {
                _ if self.headless => "no-approver",
                Surface::Ask => "user-owned-surface-ask",
                Surface::Auto if self.paused => "automation-paused",
                Surface::Auto if !passed || self.risk != Risk::Low => {
                    "user-owned-surface-human-required"
                }
                _ if exact => "exact-host-rule",
                Surface::Allow => "user-owned-surface-allow",
                _ => "user-owned-surface-reviewed",
            };
        }
        if self.paused {
            return self.human("automation-paused");
        }
        if passed && matches!(self.risk, Risk::Low | Risk::Medium) {
            return "reviewer-allow";
        }
        if passed && self.risk == Risk::High && self.rationale_available {
            return "reviewer-rationale";
        }
        self.human("reviewer-human-required")
    }
}

pub(crate) fn decide(evidence: &str) -> Option<String> {
    if evidence.len() > 512 {
        return None;
    }
    let facts: Evidence = serde_json::from_str(evidence).ok()?;
    Some(facts.verdict().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r#"{"admissionDenied":false,"headless":false,"floor":"none","exactHostTerminal":false,"surface":"none","paused":false,"success":true,"breakerOpen":false,"risk":"medium","rationaleAvailable":true}"#;

    #[test]
    fn refuses_missing_duplicate_unknown_or_malformed_evidence() {
        assert_eq!(decide(VALID).as_deref(), Some("reviewer-allow"));
        for malformed in [
            VALID.replace("\"admissionDenied\":false,", ""),
            VALID.replace('{', "{\"extra\":0,"),
            VALID.replace('{', "{\"success\":true,"),
            VALID.replace("medium", "unsafe"),
            VALID.replace("false", "null"),
            format!("{}{}", " ".repeat(512), VALID),
        ] {
            assert_eq!(decide(&malformed), None);
        }
    }

    #[test]
    fn surface_needs_low_risk_and_retains_promoted_floors() {
        let mut e: Evidence = serde_json::from_str(VALID).unwrap();
        e.surface = Surface::Auto;
        assert_eq!(e.verdict(), "user-owned-surface-human-required");
        e.risk = Risk::Low;
        assert_eq!(e.verdict(), "user-owned-surface-reviewed");
        e.floor = Floor::SandboxUnavailable;
        e.exact_host_terminal = true;
        assert_eq!(e.verdict(), "exact-host-rule");
        e.floor = Floor::Other;
        assert_eq!(e.verdict(), "floor");
        e.admission_denied = true;
        assert_eq!(e.verdict(), "admission-denied");
    }
}
