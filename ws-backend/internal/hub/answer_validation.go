package hub

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// fileNameRe matches the random per-upload filename minted by
// app/api/sessions/[id]/upload: a v4 UUID plus a lowercase extension.
var fileNameRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,16}$`)

// fileKeyBelongsTo mirrors lib/answer-file-key.ts. A FILE_UPLOAD answer's key
// is dereferenced by the REST download route to serve that file, so the WS
// write path must not let a student store a key naming a file that is not
// their own upload for this very question.
func fileKeyBelongsTo(fileKey, sessionID, questionID string) bool {
	parts := strings.Split(fileKey, "/")
	if len(parts) != 4 {
		return false
	}
	return parts[0] == "sessions" &&
		parts[1] == sessionID &&
		parts[2] == questionID &&
		fileNameRe.MatchString(parts[3])
}

// cleanAnswerContent validates an answer against the REST payload limits and
// returns the content to persist, or false if it must be refused. Like Zod's
// default object parsing on the REST path, it tolerates fields outside the
// contract but drops them, at every level: only the returned content may be
// stored, never raw. The raw cap (64 KiB) leaves headroom for JSON escaping of
// the largest rich-text answers.
func cleanAnswerContent(raw json.RawMessage, expectedType, sessionID, questionID string) (json.RawMessage, bool) {
	if len(raw) == 0 || len(raw) > 64*1024 {
		return nil, false
	}
	var value map[string]json.RawMessage
	if json.Unmarshal(raw, &value) != nil || !storableJSON(raw) {
		return nil, false
	}
	typeName, ok := stringField(value, "type", 32)
	if !ok || typeName != expectedType {
		return nil, false
	}

	clean := map[string]any{"type": typeName}
	switch expectedType {
	case "MULTIPLE_CHOICE":
		clean["selectedOptionIds"], ok = stringSlice(value["selectedOptionIds"], 200, 128)
	case "FREE_TEXT":
		clean["text"], ok = stringField(value, "text", 30000)
	case "FILL_IN_THE_BLANK":
		clean["blanks"], ok = objectsWithStrings(value["blanks"], 200, map[string]int{"id": 128, "value": 2000})
	case "FILE_UPLOAD":
		var fileKey string
		fileKey, ok = stringField(value, "fileKey", 512)
		if !ok || !fileKeyBelongsTo(fileKey, sessionID, questionID) {
			return nil, false
		}
		clean["fileKey"] = fileKey
		clean["fileName"], ok = stringField(value, "fileName", 255)
	case "MATCHING":
		clean["matches"], ok = objectsWithStrings(value["matches"], 200, map[string]int{"leftId": 128, "rightId": 128})
	case "CODE":
		if clean["code"], ok = stringField(value, "code", 50000); !ok {
			return nil, false
		}
		clean["language"], ok = stringField(value, "language", 50)
	case "TRUE_FALSE":
		var selected *bool
		ok = json.Unmarshal(value["selected"], &selected) == nil && selected != nil
		clean["selected"] = selected
	case "SHORT_ANSWER":
		clean["text"], ok = stringField(value, "text", 1000)
	case "ORDERING":
		clean["orderedIds"], ok = stringSlice(value["orderedIds"], 200, 128)
	default:
		return nil, false
	}
	if !ok {
		return nil, false
	}

	// Not json.Marshal: it escapes <, > and &, which rich text is full of.
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if enc.Encode(clean) != nil {
		return nil, false
	}
	return bytes.TrimSpace(out.Bytes()), true
}

// storableJSON reports whether Postgres can store raw as jsonb. NUL escapes,
// unpaired surrogate escapes and invalid UTF-8 all pass json.Unmarshal (which
// quietly replaces the last two) but would fail the INSERT or change the
// answer. It checks the raw bytes because decoding hides the difference. raw must already be valid JSON. Mirrors lib/storable-text.ts.
func storableJSON(raw []byte) bool {
	if !utf8.Valid(raw) {
		return false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		i++ // the escaped character, so an escaped backslash is skipped whole
		if raw[i] != 'u' {
			continue
		}
		r := hexEscape(raw[i+1:])
		i += 4
		switch {
		case r == 0:
			return false
		case utf16.IsSurrogate(r):
			next := raw[i+1:]
			if len(next) < 6 || next[0] != '\\' || next[1] != 'u' ||
				utf16.DecodeRune(r, hexEscape(next[2:])) == utf8.RuneError {
				return false
			}
			i += 6
		}
	}
	return true
}

// hexEscape decodes the four hex digits after a \u escape.
func hexEscape(digits []byte) rune {
	if len(digits) < 4 {
		return 0
	}
	v, err := strconv.ParseUint(string(digits[:4]), 16, 16)
	if err != nil {
		return 0
	}
	return rune(v)
}

// textLength counts UTF-16 code units, like JavaScript's String.length, which
// the REST validator applies the same limits to. Counting bytes refused
// answers with umlauts or emoji that REST accepts.
func textLength(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

// stringField decodes into a *string, not string, because encoding/json
// silently accepts JSON null for a non-pointer string (leaving it "" with no
// error) — which would let {"text": null} pass as an empty-but-present field.
func stringField(value map[string]json.RawMessage, key string, max int) (string, bool) {
	var field *string
	if json.Unmarshal(value[key], &field) != nil || field == nil || textLength(*field) > max {
		return "", false
	}
	return *field, true
}

func stringSlice(raw json.RawMessage, maxItems, maxItemLength int) ([]string, bool) {
	var values *[]string
	if json.Unmarshal(raw, &values) != nil || values == nil || len(*values) > maxItems {
		return nil, false
	}
	for _, value := range *values {
		if textLength(value) > maxItemLength {
			return nil, false
		}
	}
	return *values, true
}

// objectsWithStrings returns the list with only the given fields in each item.
func objectsWithStrings(raw json.RawMessage, maxItems int, fields map[string]int) ([]map[string]string, bool) {
	var values *[]map[string]json.RawMessage
	if json.Unmarshal(raw, &values) != nil || values == nil || len(*values) > maxItems {
		return nil, false
	}
	items := make([]map[string]string, len(*values))
	for i, value := range *values {
		items[i] = make(map[string]string, len(fields))
		for field, max := range fields {
			text, ok := stringField(value, field, max)
			if !ok {
				return nil, false
			}
			items[i][field] = text
		}
	}
	return items, true
}
