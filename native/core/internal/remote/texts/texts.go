// Package texts holds what this host tells the users of its devices. The texts are the app's, in the
// language it has now.
package texts

import (
	"cmp"
	"fmt"
	"strings"
	"sync"

	"github.com/kettuai/kettu/native/core/internal/remote/rpc"
)

// Texts are the texts by their keys. A blank in one is written {{name}}.
type Texts struct {
	mu            sync.RWMutex
	said, english map[string]string
}

// Set changes the language. The log has the same texts in English.
func (t *Texts) Set(said, english map[string]string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.said, t.english = said, english
}

// Say is a text with its blanks filled in, each given as its name and what goes there.
func (t *Texts) Say(key string, blanks ...any) string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return fill(cmp.Or(t.said[key], t.english[key], key), blanks)
}

// Error is an error with a text as its message, and the same in English for the log.
func (t *Texts) Error(code, key string, blanks ...any) *rpc.Error {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return &rpc.Error{
		Code:    code,
		Message: fill(cmp.Or(t.said[key], t.english[key], key), blanks),
		Log:     fill(cmp.Or(t.english[key], key), blanks),
	}
}

func fill(text string, blanks []any) string {
	for i := 0; i < len(blanks); i += 2 {
		text = strings.ReplaceAll(text, "{{"+blanks[i].(string)+"}}", fmt.Sprint(blanks[i+1]))
	}
	return text
}
