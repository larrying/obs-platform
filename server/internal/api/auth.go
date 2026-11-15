package api

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	ldap "github.com/go-ldap/ldap/v3"
)

// ---------------------------------------------------------------------------
// Session cookie (stateless, HMAC-signed)
// ---------------------------------------------------------------------------

func (s *Server) secret() []byte {
	if s.cfg.Auth.SessionSecret != "" {
		return []byte(s.cfg.Auth.SessionSecret)
	}
	// Standalone mode: derive a per-process secret so cookies do not survive
	// a restart. Production must set auth.session_secret from a Secret.
	return s.ephemeralSecret
}

func (s *Server) signSession(user, role string) string {
	exp := strconv.FormatInt(time.Now().Add(12*time.Hour).Unix(), 10)
	payload := user + "|" + role + "|" + exp
	b64 := base64.RawURLEncoding.EncodeToString([]byte(payload))
	mac := hmac.New(sha256.New, s.secret())
	mac.Write([]byte(b64))
	return b64 + "." + hex.EncodeToString(mac.Sum(nil))
}

func (s *Server) verifySession(v string) (string, string, error) {
	parts := strings.SplitN(v, ".", 2)
	if len(parts) != 2 {
		return "", "", errors.New("malformed session")
	}
	mac := hmac.New(sha256.New, s.secret())
	mac.Write([]byte(parts[0]))
	if !hmac.Equal([]byte(hex.EncodeToString(mac.Sum(nil))), []byte(parts[1])) {
		return "", "", errors.New("bad signature")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", "", err
	}
	f := strings.Split(string(raw), "|")
	if len(f) != 3 {
		return "", "", errors.New("malformed payload")
	}
	exp, _ := strconv.ParseInt(f[2], 10, 64)
	if time.Now().Unix() > exp {
		return "", "", errors.New("expired")
	}
	return f[0], f[1], nil
}

// ---------------------------------------------------------------------------
// LDAP
// ---------------------------------------------------------------------------

// ldapBind authenticates a user against the corporate directory and resolves
// the role from group membership.
func (s *Server) ldapBind(user, pass string) (string, error) {
	cfg := s.cfg.Auth.LDAP
	if cfg.URL == "" {
		return "", errors.New("ldap not configured")
	}
	if user == "" || pass == "" {
		return "", errors.New("empty credentials")
	}
	conn, err := ldap.DialURL(cfg.URL, ldap.DialWithDialer(&net.Dialer{Timeout: 5 * time.Second}))
	if err != nil {
		return "", fmt.Errorf("ldap dial: %w", err)
	}
	defer conn.Close()
	conn.SetTimeout(8 * time.Second)
	if cfg.StartTLS {
		if err := conn.StartTLS(&tls.Config{ServerName: hostOf(cfg.URL), MinVersion: tls.VersionTLS12}); err != nil {
			return "", fmt.Errorf("starttls: %w", err)
		}
	}
	if cfg.BindDN != "" {
		if err := conn.Bind(cfg.BindDN, cfg.BindPassword); err != nil {
			return "", fmt.Errorf("service bind: %w", err)
		}
	}
	filter := cfg.UserFilter
	if strings.Contains(filter, "%s") {
		filter = fmt.Sprintf(filter, ldap.EscapeFilter(user))
	} else if filter == "" {
		filter = "(uid=" + ldap.EscapeFilter(user) + ")"
	}
	res, err := conn.Search(ldap.NewSearchRequest(
		cfg.BaseDN, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 2, 5, false,
		filter, []string{"dn", "cn", "memberOf"}, nil,
	))
	if err != nil {
		return "", fmt.Errorf("ldap search: %w", err)
	}
	if len(res.Entries) != 1 {
		return "", errors.New("user not found")
	}
	dn := res.Entries[0].DN
	// Verify the password with a bind as the user.
	if err := conn.Bind(dn, pass); err != nil {
		return "", errors.New("invalid password")
	}
	// Resolve role from groups.
	groups := res.Entries[0].GetAttributeValues("memberOf")
	for _, g := range groups {
		for dnPrefix, role := range s.cfg.Auth.RoleMapping {
			if strings.Contains(strings.ToLower(g), strings.ToLower(dnPrefix)) {
				return role, nil
			}
		}
	}
	return "dev", nil
}

func hostOf(url string) string {
	u := strings.TrimPrefix(strings.TrimPrefix(url, "ldap://"), "ldaps://")
	if i := strings.Index(u, ":"); i > 0 {
		return u[:i]
	}
	return u
}

func decodeJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	b, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func mustRandom(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}
