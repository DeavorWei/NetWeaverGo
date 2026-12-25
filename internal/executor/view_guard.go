package executor

import "strings"

var viewEnteringExact = map[string]struct{}{
	"system-view":        {},
	"sys":                {},
	"diagnose":           {},
	"configure terminal": {},
	"conf t":             {},
	"config t":           {},
	"enable":             {},
	"aaa":                {},
	"security-policy":    {},
	"nat-policy":         {},
	"ospf":               {},
	"ospfv3":             {},
	"isis":               {},
	"rip":                {},
	"ripng":              {},
	"bgp":                {},
}

var viewEnteringPrefixes = []string{
	"interface ",
	"int ",
	"vlan ",
	"acl ",
	"bgp ",
	"ospf ",
	"ospfv3 ",
	"isis ",
	"rip ",
	"ripng ",
	"router ",
	"line ",
	"vsi ",
	"bridge-domain ",
	"route-policy ",
	"route-map ",
	"policy-map ",
	"class-map ",
	"traffic classifier ",
	"traffic behavior ",
	"traffic policy ",
	"user-interface ",
	"ip access-list ",
	"vrf definition ",
	"local-user ",
	"security-policy ",
	"nat-policy ",
	"ike ",
	"ipsec ",
}

// IsViewEnteringCommand reports whether cmd attempts to enter a CLI configuration
// subview/context. When such a command fails, subsequent child commands must NOT
// be sent blindly into the parent view (ConfigViewGuard).
func IsViewEnteringCommand(cmd string) bool {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return false
	}
	if IsReadOnlyCommand(trimmed) {
		return false
	}
	lower := strings.ToLower(trimmed)
	// Removing/negating objects (undo/no) does not enter a child view.
	if strings.HasPrefix(lower, "undo ") || strings.HasPrefix(lower, "no ") {
		return false
	}
	if _, ok := viewEnteringExact[lower]; ok {
		return true
	}
	for _, prefix := range viewEnteringPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}
