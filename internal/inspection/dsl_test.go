package inspection

import (
	"testing"
)

func TestDSLInterpreter_LoadBuiltin(t *testing.T) {
	interp := NewDSLInterpreter()
	err := interp.LoadBuiltin()
	if err != nil {
		t.Fatalf("LoadBuiltin 失败: %v", err)
	}

	rules := interp.AllRules()
	if len(rules) < 60 {
		t.Errorf("预期加载规则数 >= 60，实际加载: %d", len(rules))
	}
	t.Logf("成功内嵌加载 %d 条 DSL 巡检规则", len(rules))

	// 检查各类目规则是否存在
	categories := make(map[string]int)
	for _, r := range rules {
		categories[r.Category]++
	}
	if categories["Health"] < 20 {
		t.Errorf("Health 规则数量不足: %d", categories["Health"])
	}
	if categories["Reliability"] < 10 {
		t.Errorf("Reliability 规则数量不足: %d", categories["Reliability"])
	}
	if categories["BASE"] < 8 {
		t.Errorf("BASE 规则数量不足: %d", categories["BASE"])
	}
	if categories["BGP"]+categories["OSPF"]+categories["Routing"] < 10 {
		t.Errorf("路由类规则数量不足")
	}
}

// P0-8：内置规则必须能按"依赖命令"检索到，作为按命令触发判定的基础
func TestDSLInterpreter_RulesForCommand(t *testing.T) {
	interp := NewDSLInterpreter()
	if err := interp.LoadBuiltin(); err != nil {
		t.Fatalf("加载内置规则失败: %v", err)
	}
	all := interp.AllRules()
	if len(all) == 0 {
		t.Fatal("内置 DSL 规则不应为空")
	}

	var target *DSLRule
	for _, r := range all {
		if len(r.Commands) > 0 && r.Commands[0] != "" {
			target = r
			break
		}
	}
	if target == nil {
		t.Skip("内置规则未声明依赖命令")
	}

	found := false
	for _, r := range interp.RulesForCommand(target.Commands[0]) {
		if r.CheckNo == target.CheckNo {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("命令 %q 应检索到规则 %s", target.Commands[0], target.CheckNo)
	}
	if len(interp.RulesForCommand("__no_such_command__")) != 0 {
		t.Fatal("不存在的命令不应命中任何规则")
	}
}

func TestDSLRule_MatchesScope(t *testing.T) {
	rule := &DSLRule{
		CheckNo: "TEST-001",
		Scope: RuleScope{
			Vendors:  []string{"huawei", "h3c"},
			Models:   []string{"^CE.*", "S67.*"},
			Versions: []string{"V200R.*"},
		},
	}

	// 命中
	if !rule.MatchesScope("huawei", "CE6800", "V200R019C00") {
		t.Errorf("预期命中 scope")
	}
	if !rule.MatchesScope("H3C", "S6720", "V200R020") {
		t.Errorf("预期命中 scope")
	}

	// 厂商不匹配
	if rule.MatchesScope("cisco", "CE6800", "V200R019C00") {
		t.Errorf("cisco 不应命中")
	}

	// 款型不匹配
	if rule.MatchesScope("huawei", "NE40E", "V200R019C00") {
		t.Errorf("NE40E 不应命中")
	}

	// 版本不匹配
	if rule.MatchesScope("huawei", "CE6800", "V100R001") {
		t.Errorf("V100R001 不应命中")
	}
}

func TestDSLInterpreter_Evaluate_Threshold(t *testing.T) {
	interp := NewDSLInterpreter()

	rule := &DSLRule{
		CheckNo:   "HEALTH-001",
		Category:  "Health",
		RiskLevel: "critical",
		Extract: ExtractSpec{
			Fields: []FieldExtract{
				{Name: "cpu_usage", Pattern: "CPU usage\\s*:\\s*([0-9.]+)%", Group: 1},
			},
		},
		Assert: AssertSpec{
			Type:     "threshold",
			Field:    "cpu_usage",
			Expr:     85.0,
			Operator: "<=",
		},
	}

	// 正常情况: 45.5% <= 85.0
	resPass := interp.Evaluate(rule, &EvaluateInput{
		RunID:    "run-1",
		DeviceIP: "10.0.0.1",
		RawEcho:  "Slot 1 CPU usage : 45.5% (Max: 60%)",
	})
	if resPass.Status != string(ResultPass) {
		t.Errorf("预期 Pass，实际: %s, 原因: %s", resPass.Status, resPass.Problem)
	}

	// 超标情况: 92.1% > 85.0
	resFail := interp.Evaluate(rule, &EvaluateInput{
		RunID:    "run-2",
		DeviceIP: "10.0.0.1",
		RawEcho:  "Slot 1 CPU usage : 92.1% (Max: 99%)",
	})
	if resFail.Status != string(ResultFail) {
		t.Errorf("预期 Fail，实际: %s", resFail.Status)
	}
}

func TestDSLInterpreter_Evaluate_KeywordsAndRegex(t *testing.T) {
	interp := NewDSLInterpreter()

	// must_not_contain
	rulePower := &DSLRule{
		CheckNo: "HEALTH-003",
		Extract: ExtractSpec{
			Fields: []FieldExtract{
				{Name: "power_status", Pattern: "Power\\s+\\S+\\s+(Normal|Fail)", Group: 1},
			},
		},
		Assert: AssertSpec{
			Type:  "must_not_contain",
			Field: "power_status",
			Expr:  "Fail",
		},
	}

	resPowerOk := interp.Evaluate(rulePower, &EvaluateInput{
		RawEcho: "Power PWR1 Normal",
	})
	if resPowerOk.Status != string(ResultPass) {
		t.Errorf("预期 Pass")
	}

	resPowerBad := interp.Evaluate(rulePower, &EvaluateInput{
		RawEcho: "Power PWR1 Fail",
	})
	if resPowerBad.Status != string(ResultFail) {
		t.Errorf("预期 Fail")
	}

	// 多实例回归：首行 Normal、后续行 Fail 必须判定 Fail 且记录 EvidenceJSON
	resPowerSecondLineBad := interp.Evaluate(rulePower, &EvaluateInput{
		RawEcho: "Power PWR1 Normal\nPower PWR2 Fail",
	})
	if resPowerSecondLineBad.Status != string(ResultFail) {
		t.Errorf("多行回显后续行异常应判定 Fail，实际 %s", resPowerSecondLineBad.Status)
	}
	if resPowerSecondLineBad.EvidenceJSON == "" {
		t.Errorf("应填充 EvidenceJSON 举证信息")
	}

	// 非法正则与未知断言类型均应返回 TEST_EXCEPT，不得静默 PASS
	resBadRegex := interp.Evaluate(&DSLRule{
		CheckNo:   "TEST-BAD-REGEX",
		RiskLevel: "critical",
		Assert:    AssertSpec{Type: "regex", Expr: "[invalid("},
	}, &EvaluateInput{RawEcho: "hello"})
	if resBadRegex.Status != string(ResultExcept) {
		t.Errorf("非法正则应返回 TEST_EXCEPT，实际 %s", resBadRegex.Status)
	}
	if resBadRegex.Severity != string(SeverityBlocker) {
		t.Errorf("critical 应映射为 blocker，实际 %s", resBadRegex.Severity)
	}

	resUnknownAssert := interp.Evaluate(&DSLRule{
		CheckNo: "TEST-UNKNOWN-ASSERT",
		Assert:  AssertSpec{Type: "unknown_op", Expr: "x"},
	}, &EvaluateInput{RawEcho: "hello"})
	if resUnknownAssert.Status != string(ResultExcept) {
		t.Errorf("未知断言类型应返回 TEST_EXCEPT，实际 %s", resUnknownAssert.Status)
	}

	// regex
	ruleIP := &DSLRule{
		CheckNo: "BASE-007",
		Extract: ExtractSpec{
			Fields: []FieldExtract{
				{Name: "syslog_host", Pattern: "info-center loghost\\s+([0-9.]+)", Group: 1},
			},
		},
		Assert: AssertSpec{
			Type:  "regex",
			Field: "syslog_host",
			Expr:  `^\d+\.\d+\.\d+\.\d+$`,
		},
	}

	resIPOk := interp.Evaluate(ruleIP, &EvaluateInput{
		RawEcho: "info-center loghost 192.168.1.100",
	})
	if resIPOk.Status != string(ResultPass) {
		t.Errorf("预期 Pass")
	}
}

func TestDSLInterpreter_PreCollectAndInheritance(t *testing.T) {
	interp := NewDSLInterpreter()

	// 1. 前置采集执行
	preItem := &PreCollectItem{
		Name:    "get_sys_version",
		Command: "display version",
		Extract: ExtractSpec{
			Fields: []FieldExtract{
				{Name: "patch_str", Pattern: "Patch Version: (V[0-9A-Z]+)", Group: 1},
			},
		},
		StoreAs: "global_patch_version",
	}
	k, v := interp.ExecutePreCollect(preItem, "Huawei Versatile OS\nPatch Version: V200R019SPH001\nUptime: 10 days")
	if k != "global_patch_version" || v != "V200R019SPH001" {
		t.Fatalf("前置采集提取异常: key=%s, val=%s", k, v)
	}

	// 2. 父规则与子规则继承
	childRule := &DSLRule{
		CheckNo:       "BASE-CHILD-01",
		Category:      "BASE",
		ParentCheckNo: "BASE-PARENT-01", // 继承父规则断言
	}

	// 注册父规则到解释器
	_ = interp.LoadBuiltin()
	_, _ = interp.ImportRulesJSON([]byte(`[{"checkno":"BASE-PARENT-01","category":"BASE","assert":{"type":"must_contain","field":"global_patch_version","expr":"SPH001"}}]`))

	// 子规则无命令回显，但直接消费 ContextVars 中的前置变量
	res := interp.Evaluate(childRule, &EvaluateInput{
		ContextVars: map[string]string{
			"global_patch_version": v,
		},
	})

	if res.Status != string(ResultPass) {
		t.Errorf("预期继承父规则并消费 ContextVars 评估 Pass，实际: %s, 原因: %s", res.Status, res.Problem)
	}
}

func TestDSLInterpreter_Evaluate_FieldScopedMustContainAndNotContain(t *testing.T) {
	interp := NewDSLInterpreter()
	if err := interp.LoadBuiltin(); err != nil {
		t.Fatalf("LoadBuiltin 失败: %v", err)
	}

	// REL-010: rawEcho 本身包含 "Alarm"（字段标签），但提取值 tx_power_alarm 为 "Normal"，不应误报失败
	rel010 := interp.FindRule("REL-010")
	if rel010 == nil {
		t.Fatal("应加载内置规则 REL-010")
	}
	resOk := interp.Evaluate(rel010, &EvaluateInput{
		RunID:    "run-rel-10",
		DeviceIP: "10.0.0.1",
		RawEcho:  "Tx Power Low Alarm : Normal\nRx Power Low Alarm : Normal",
	})
	if resOk.Status != string(ResultPass) {
		t.Fatalf("REL-010 正常回显不应误报失败: status=%s actual=%q problem=%s", resOk.Status, resOk.ActualValue, resOk.Problem)
	}

	resBad := interp.Evaluate(rel010, &EvaluateInput{
		RunID:    "run-rel-10",
		DeviceIP: "10.0.0.1",
		RawEcho:  "Tx Power Low Alarm : Alarm",
	})
	if resBad.Status != string(ResultFail) {
		t.Fatalf("REL-010 告警回显应判定失败: status=%s", resBad.Status)
	}

	// REL-011: 同样校验仅针对提取字段 rx_power_alarm
	rel011 := interp.FindRule("REL-011")
	if rel011 == nil {
		t.Fatal("应加载内置规则 REL-011")
	}
	resRxOk := interp.Evaluate(rel011, &EvaluateInput{
		RunID:    "run-rel-11",
		DeviceIP: "10.0.0.1",
		RawEcho:  "Rx Power Low Alarm : Normal",
	})
	if resRxOk.Status != string(ResultPass) {
		t.Fatalf("REL-011 正常回显不应误报失败: status=%s problem=%s", resRxOk.Status, resRxOk.Problem)
	}

	// must_contain: rawEcho 包含关键字但指定字段提取值不包含时必须判定失败
	ruleContain := &DSLRule{
		CheckNo: "TEST-CONTAIN",
		Extract: ExtractSpec{
			Fields: []FieldExtract{
				{Name: "sync_status", Pattern: "HA Status\\s*:\\s*(\\S+)", Group: 1},
			},
		},
		Assert: AssertSpec{
			Type:  "must_contain",
			Field: "sync_status",
			Expr:  "Sync",
		},
	}
	resContainFail := interp.Evaluate(ruleContain, &EvaluateInput{
		RawEcho: "Data Sync Check\nHA Status : Ready",
	})
	if resContainFail.Status != string(ResultFail) {
		t.Fatalf("must_contain 当提取字段不含目标词时应失败，实际: %s", resContainFail.Status)
	}
}

func TestDSLInterpreter_Evaluate_ThresholdOperatorsAndParseError(t *testing.T) {
	interp := NewDSLInterpreter()

	// 1. 无效数值门限应返回 TEST_EXCEPT 而非按 0 静默比较
	invalidLimitRule := &DSLRule{
		CheckNo: "TEST-BAD-LIMIT",
		Extract: ExtractSpec{
			Fields: []FieldExtract{{Name: "val", Pattern: "val=(\\d+)", Group: 1}},
		},
		Assert: AssertSpec{
			Type:     "threshold",
			Field:    "val",
			Expr:     "not-a-number",
			Operator: "<=",
		},
	}
	resBadLimit := interp.Evaluate(invalidLimitRule, &EvaluateInput{RawEcho: "val=0"})
	if resBadLimit.Status != string(ResultExcept) {
		t.Fatalf("无法解析门限时应返回 TEST_EXCEPT，实际: %s", resBadLimit.Status)
	}

	// 2. != 操作符
	notEqRule := &DSLRule{
		CheckNo: "TEST-NEQ",
		Extract: ExtractSpec{
			Fields: []FieldExtract{{Name: "val", Pattern: "val=(\\d+)", Group: 1}},
		},
		Assert: AssertSpec{
			Type:     "threshold",
			Field:    "val",
			Expr:     0.0,
			Operator: "!=",
		},
	}
	if res := interp.Evaluate(notEqRule, &EvaluateInput{RawEcho: "val=3"}); res.Status != string(ResultPass) {
		t.Fatalf("3 != 0 应 PASS，实际: %s", res.Status)
	}
	if res := interp.Evaluate(notEqRule, &EvaluateInput{RawEcho: "val=0"}); res.Status != string(ResultFail) {
		t.Fatalf("0 != 0 应 FAIL，实际: %s", res.Status)
	}

	// 3. between 操作符（数组与字符串格式 + 非法格式）
	betweenArrRule := &DSLRule{
		CheckNo: "TEST-BETWEEN-ARR",
		Extract: ExtractSpec{
			Fields: []FieldExtract{{Name: "temp", Pattern: "temp=([0-9.-]+)", Group: 1}},
		},
		Assert: AssertSpec{
			Type:     "threshold",
			Field:    "temp",
			Expr:     []interface{}{10.0, 65.0},
			Operator: "between",
		},
	}
	if res := interp.Evaluate(betweenArrRule, &EvaluateInput{RawEcho: "temp=42.5"}); res.Status != string(ResultPass) {
		t.Fatalf("42.5 between [10, 65] 应 PASS，实际: %s", res.Status)
	}
	if res := interp.Evaluate(betweenArrRule, &EvaluateInput{RawEcho: "temp=70"}); res.Status != string(ResultFail) {
		t.Fatalf("70 between [10, 65] 应 FAIL，实际: %s", res.Status)
	}

	betweenStrRule := *betweenArrRule
	betweenStrRule.Assert.Expr = "10,65"
	if res := interp.Evaluate(&betweenStrRule, &EvaluateInput{RawEcho: "temp=10"}); res.Status != string(ResultPass) {
		t.Fatalf("10 between '10,65' 应 PASS，实际: %s", res.Status)
	}

	betweenBadRule := *betweenArrRule
	betweenBadRule.Assert.Expr = "invalid-range"
	if res := interp.Evaluate(&betweenBadRule, &EvaluateInput{RawEcho: "temp=20"}); res.Status != string(ResultExcept) {
		t.Fatalf("非法 between 门限应返回 TEST_EXCEPT，实际: %s", res.Status)
	}
}
