package main

import (
	"slices"
	"testing"

	"tailscale.com/health/healthmsg"
)

func TestReportedHealth(t *testing.T) {
	const advisory = healthmsg.WarnAcceptRoutesOff
	if got := reportedHealth([]string{advisory}); got == nil || len(got) != 0 {
		t.Fatalf("expected an empty health list, got %#v", got)
	}
	warnings := []string{"offline", advisory, "DNS failure", advisory + " (unexpected)"}
	before := slices.Clone(warnings)
	got := reportedHealth(warnings)
	if !slices.Equal(got, []string{"offline", "DNS failure", advisory + " (unexpected)"}) {
		t.Fatalf("unexpected health list: %q", got)
	}
	if !slices.Equal(warnings, before) {
		t.Fatal("original health list was modified")
	}
}
