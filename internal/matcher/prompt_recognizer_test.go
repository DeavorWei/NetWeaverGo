package matcher

import "testing"

func TestIsPromptStrict_WithEmbeddedPolicies(t *testing.T) {
	pm := NewPolicyMatcher()
	if err := pm.LoadEmbedded(); err != nil {
		t.Fatalf("LoadEmbedded failed: %v", err)
	}

	vendors := []string{"*", "huawei", "h3c", "cisco"}
	invalidPrompts := []string{
		"#",
		"###",
		"--->",
		"====#",
		"[---]",
		"<--->",
		"Info: Operation succeeded. [OK]",
		"VLAN [10]",
		"<The current login time is 2026-12-25>",
		"Description: uplink to core #",
		"interface comment >",
		"config line [item]",
	}

	for _, vendor := range vendors {
		p := pm.Resolve("*", vendor, "*")
		m := NewStreamMatcherWithPolicy(p)

		for _, bad := range invalidPrompts {
			if m.IsPromptStrict(bad) {
				t.Errorf("vendor=%s: %q must NOT be matched by IsPromptStrict", vendor, bad)
			}
		}
	}

	validByVendor := map[string][]string{
		"huawei": {"<SW1>", "[SW1]", "[SW1-GigabitEthernet0/0/1]", "HRP_M<FW-1>", "HRP_S[FW-2]", "<SW1>  "},
		"h3c":    {"<H3C>", "[H3C]", "[H3C-GE1/0/1]"},
		"cisco":  {"SW1>", "SW1#", "SW1(config)#", "SW1(config-if)#"},
		"*":      {"<SW1>", "[SW1-GE0/0/1]", "HRP_M<FW-1>", "SW1#", "SW1(config-if)#"},
	}

	for vendor, prompts := range validByVendor {
		p := pm.Resolve("*", vendor, "*")
		m := NewStreamMatcherWithPolicy(p)
		for _, good := range prompts {
			if !m.IsPromptStrict(good) {
				t.Errorf("vendor=%s: expected %q to match IsPromptStrict", vendor, good)
			}
		}
	}
}

func TestPromptRecognizer_HostFingerprintEnforcement(t *testing.T) {
	pm := NewPolicyMatcher()
	if err := pm.LoadEmbedded(); err != nil {
		t.Fatalf("LoadEmbedded failed: %v", err)
	}
	m := NewStreamMatcherWithPolicy(pm.Resolve("*", "huawei", "*"))
	rec := NewPromptRecognizer(m, "huawei")
	rec.Calibrate("<SW1>")

	// Mid-output bracket headers must be rejected.
	for _, fake := range []string{"[Slot_0]", "[BackPlane_1]", "[Main_Board]", "<configuration>", "[SW10]"} {
		if ok, _ := rec.Match(fake, false); ok {
			t.Errorf("expected mid-output token %q to be rejected for calibrated host <SW1>", fake)
		}
	}

	// Same device prompts across views must be accepted.
	for _, real := range []string{"<SW1>", "[SW1]", "[SW1-GigabitEthernet0/0/1]", "HRP_M[SW1]", "HRP_S<SW1>"} {
		if ok, _ := rec.Match(real, false); !ok {
			t.Errorf("expected same-host prompt %q to be accepted for calibrated host <SW1>", real)
		}
	}

	// Hostname change command allows adopting a new hostname.
	if ok, _ := rec.Match("<CORE-NEW>", false); ok {
		t.Fatal("expected different host prompt to be rejected when allowHostChange=false")
	}
	if ok, p := rec.Match("<CORE-NEW>", true); !ok || p != "<CORE-NEW>" {
		t.Fatalf("expected different host prompt to be accepted when allowHostChange=true, got ok=%v p=%q", ok, p)
	}
	rec.Calibrate("<CORE-NEW>")
	if ok, _ := rec.Match("[CORE-NEW-GE0/0/1]", false); !ok {
		t.Fatal("expected recalibrated prompt family to match")
	}
	if ok, _ := rec.Match("<SW1>", false); ok {
		t.Fatal("expected old hostname to be rejected after recalibration")
	}
}

func TestPromptRecognizer_SubviewCalibrationAllowsParentView(t *testing.T) {
	rec := NewPromptRecognizer(NewStreamMatcher(), "huawei")
	rec.Calibrate("[SW1-GE0/0/1]")

	if ok, _ := rec.Match("[SW1]", false); !ok {
		t.Fatal("expected parent view [SW1] to match when calibrated at [SW1-GE0/0/1]")
	}
	if ok, _ := rec.Match("<SW1>", false); !ok {
		t.Fatal("expected user view <SW1> to match when calibrated at [SW1-GE0/0/1]")
	}
	if ok, _ := rec.Match("[Slot_0]", false); ok {
		t.Fatal("expected unrelated bracket header [Slot_0] to be rejected")
	}
}

func TestPromptRecognizer_LinuxDirectoryChange(t *testing.T) {
	m := NewStreamMatcher()
	m.ConfigureFromProfile([]string{"$", "#", ">"}, []string{`[\w\-]+@[\w\-]+:[~/\w\-]*\$\s*$`}, []string{"--More--"})
	rec := NewPromptRecognizer(m, "linux")
	rec.Calibrate("user@ubuntu-server:~$")

	if ok, _ := rec.Match("user@ubuntu-server:/tmp$", false); !ok {
		t.Fatal("expected Linux prompt after cd /tmp to match same user@host")
	}
	if ok, _ := rec.Match("other@other-host:/tmp$", false); ok {
		t.Fatal("expected different Linux host to be rejected")
	}
}

func TestEmbeddedPolicies_EscapingAndConfirmAnchors(t *testing.T) {
	pm := NewPolicyMatcher()
	if err := pm.LoadEmbedded(); err != nil {
		t.Fatalf("LoadEmbedded failed: %v", err)
	}

	// Confirm pattern must NOT fire on ordinary prose containing "continue" or "are you sure".
	huawei := NewStreamMatcherWithPolicy(pm.Resolve("*", "huawei", "*"))
	if matched, _ := huawei.CheckConfirmPrompt("The operation will continue normally after sync."); matched {
		t.Fatal("huawei confirmPatterns must not match unanchored 'continue' in ordinary prose")
	}
	if matched, _ := huawei.CheckConfirmPrompt("Are you sure you want to read the documentation"); matched {
		t.Fatal("huawei confirmPatterns must not match unanchored 'Are you sure' without ?/: at line end")
	}
	if matched, _ := huawei.CheckConfirmPrompt("Warning: The operation will continue. Continue? [Y/N]:"); !matched {
		t.Fatal("huawei confirmPatterns must match real [Y/N]: prompt")
	}

	// Escaping fix: bare caret line and info: must compile and match properly.
	for _, vendor := range []string{"*", "huawei", "h3c"} {
		m := NewStreamMatcherWithPolicy(pm.Resolve("*", vendor, "*"))
		if hit, _ := m.MatchErrorRule("          ^"); !hit {
			t.Errorf("vendor=%s: expected caret error line to match fixed regex", vendor)
		}
	}
	def := NewStreamMatcherWithPolicy(pm.Resolve("*", "unknown", "*"))
	if hit, rule := def.MatchErrorRule("info: nothing changed"); !hit || rule == nil || rule.Severity != SeverityWarning {
		t.Fatalf("default policy: expected 'info:' to match warning rule, got hit=%v rule=%+v", hit, rule)
	}
}

func TestAnalyzeOutputErrors_DeduplicatesCaretAndErrorLine(t *testing.T) {
	pm := NewPolicyMatcher()
	if err := pm.LoadEmbedded(); err != nil {
		t.Fatalf("LoadEmbedded failed: %v", err)
	}
	m := NewStreamMatcherWithPolicy(pm.Resolve("*", "huawei", "*"))

	lines := []string{
		"bad cmd",
		"          ^",
		"Error: Unrecognized command found at '^' position.",
		"Warning: check syntax",
	}
	crit, warns := AnalyzeOutputErrors(m, lines)
	if crit == nil {
		t.Fatal("expected a critical error")
	}
	if crit.Line != "Error: Unrecognized command found at '^' position." {
		t.Fatalf("expected descriptive Error line to be prioritized over '^', got %q", crit.Line)
	}
	if len(crit.AllLines) != 2 {
		t.Fatalf("expected 2 merged critical lines, got %d: %v", len(crit.AllLines), crit.AllLines)
	}
	if len(warns) != 1 {
		t.Fatalf("expected 1 warning, got %d", len(warns))
	}
}
