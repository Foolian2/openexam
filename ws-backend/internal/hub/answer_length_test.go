package hub

import (
	"encoding/json"
	"strings"
	"testing"
)

// The limits are JavaScript string lengths (lib/validators/answer.ts), not
// bytes: an umlaut counts as one, an emoji outside the BMP as two.
func TestAnswerLengthCountsLikeTheRestValidator(t *testing.T) {
	for _, tc := range []struct {
		name string
		text string
		want bool
	}{
		{"umlauts at the limit", strings.Repeat("ü", 1000), true},
		{"umlauts over the limit", strings.Repeat("ü", 1001), false},
		{"emoji at the limit", strings.Repeat("😀", 500), true},
		{"emoji over the limit", strings.Repeat("😀", 501), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]string{"type": "SHORT_ANSWER", "text": tc.text})
			if err != nil {
				t.Fatal(err)
			}
			if _, got := cleanAnswerContent(raw, "SHORT_ANSWER", "s", "q"); got != tc.want {
				t.Errorf("cleanAnswerContent valid = %v, want %v", got, tc.want)
			}
		})
	}
	ids, err := json.Marshal(map[string]any{"type": "ORDERING", "orderedIds": []string{strings.Repeat("é", 128)}})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := cleanAnswerContent(ids, "ORDERING", "s", "q"); !ok {
		t.Error("an id of 128 two-byte characters was rejected")
	}
}
