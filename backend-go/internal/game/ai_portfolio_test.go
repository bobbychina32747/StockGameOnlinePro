package game

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAIPortfolioReads(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		q := r.URL.Query()
		if r.Method != "GET" || q.Get("market") != "HK" || r.Header.Get("Authorization") != "Bearer fixture" {
			t.Errorf("unexpected upstream request %s %s", r.Method, r.URL)
		}
		switch r.URL.Path {
		case "/api/market/ai-portfolio":
			if q.Get("kind") != "bot" || q.Get("id") != "bot_alpha" {
				t.Errorf("wrong AI identity %v", q)
			}
			json.NewEncoder(w).Encode(object{"cash": 125.75})
		case "/api/ranking":
			if q.Get("botsOnly") != "true" || q.Get("limit") != "50" {
				t.Errorf("missing bot ranking filters %v", q)
			}
			json.NewEncoder(w).Encode([]object{{"market": "HK", "isBot": true, "botKey": "bot_alpha"}, {"market": "CN", "isBot": true}, {"market": "HK", "isBot": false}})
		default:
			t.Errorf("unknown upstream path %s", r.URL.Path)
		}
	}))
	defer upstream.Close()
	up, err := NewUpstream(upstream.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{up: up}
	session := &Session{GameToken: "fixture", Principal: Principal{Market: "HK"}}
	get := func(path, query string) (any, error) {
		return server.readRoute(httptest.NewRequest("GET", "/api/v2/"+path+query, nil), session, path)
	}
	detail, err := get("ai-portfolio", "?kind=bot&id=bot_alpha&market=US")
	if err != nil || num(obj(detail)["cash"]) != 125.75 {
		t.Fatalf("portfolio currency or response changed: %v %v", detail, err)
	}
	rows, err := get("bot-rankings", "?market=US")
	if err != nil || len(list(rows)) != 1 || obj(list(rows)[0])["botKey"] != "bot_alpha" {
		t.Fatalf("unexpected bot rankings: %v %v", rows, err)
	}
	for _, query := range []string{"?kind=human&id=user1", "?kind=opponent&id="} {
		if _, err := get("ai-portfolio", query); err == nil {
			t.Fatalf("accepted invalid selection %s", query)
		}
	}
	if calls != 2 {
		t.Fatalf("unexpected upstream call count %d", calls)
	}
}
