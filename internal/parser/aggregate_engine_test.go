package parser

import (
	"regexp"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAggregateEngine_FilldownUpdatedByCaptureRules(t *testing.T) {
	tpl := &CompiledTemplate{
		RegexTemplate: RegexTemplate{
			CommandKey: "filldown_test",
			Engine:     EngineAggregate,
			Aggregation: &AggregationConfig{
				Filldown: []string{"chassis"},
				EmitWhen: []string{"port"},
			},
		},
		CompiledRecordStart: []*regexp.Regexp{
			regexp.MustCompile(`^Port:\s*(?P<port>\S+)`),
		},
		CompiledCaptureRules: []CompiledCaptureRule{
			{
				Pattern: regexp.MustCompile(`^Chassis:\s*(?P<chassis>\S+)`),
				Mode:    "set",
			},
			{
				Pattern: regexp.MustCompile(`^Status:\s*(?P<status>\S+)`),
				Mode:    "set",
			},
		},
	}

	raw := `
Port: GE1/0/1
Chassis: Slot-1
Status: UP
Port: GE1/0/2
Status: DOWN
Port: GE2/0/1
Chassis: Slot-2
Status: UP
Port: GE2/0/2
Status: UP
`

	engine := NewAggregateEngine()
	rows, err := engine.ParseWithTemplate(tpl, raw)
	require.NoError(t, err)
	require.Len(t, rows, 4)

	assert.Equal(t, "Slot-1", rows[0]["chassis"])
	assert.Equal(t, "GE1/0/1", rows[0]["port"])

	// 第 2 条记录未显式出现 Chassis 行，应继承 captureRules 回写的 filldown 值 Slot-1
	assert.Equal(t, "Slot-1", rows[1]["chassis"])
	assert.Equal(t, "GE1/0/2", rows[1]["port"])
	assert.Equal(t, "DOWN", rows[1]["status"])

	// 第 3 条更新为 Slot-2，第 4 条应继承 Slot-2
	assert.Equal(t, "Slot-2", rows[2]["chassis"])
	assert.Equal(t, "Slot-2", rows[3]["chassis"])
	assert.Equal(t, "GE2/0/2", rows[3]["port"])
}
