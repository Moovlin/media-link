// Command medialink runs the Media Link HTTP server and maintenance commands.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/media-link/media-link/internal/api"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/feed"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/notify"
	"github.com/media-link/media-link/internal/oidc"
	"github.com/media-link/media-link/internal/reenrich"
	"github.com/media-link/media-link/internal/store/opener"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	logger := newLogger(cfg)

	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}

	switch command {
	case "serve":
		return serve(cfg, logger)
	case "migrate":
		st, err := opener.Open(context.Background(), cfg, logger)
		if err != nil {
			return err
		}
		defer st.Close()
		logger.Info("migrations complete")
		return nil
	case "token":
		return tokenCommand(cfg, logger, os.Args[2:])
	case "re-enrich":
		return reEnrichCommand(cfg, logger, os.Args[2:])
	case "healthcheck":
		return healthcheck(cfg)
	default:
		return fmt.Errorf("unknown command %q (expected serve, migrate, token, re-enrich or healthcheck)", command)
	}
}

func newLogger(cfg *config.Config) *slog.Logger {
	var level slog.Level
	switch cfg.LogLevel {
	case "debug":
		level = slog.LevelDebug
	case "warn":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	default:
		level = slog.LevelInfo
	}
	options := &slog.HandlerOptions{Level: level}
	var handler slog.Handler
	if cfg.LogFormat == "json" {
		handler = slog.NewJSONHandler(os.Stdout, options)
	} else {
		handler = slog.NewTextHandler(os.Stdout, options)
	}
	return slog.New(handler)
}

func serve(cfg *config.Config, logger *slog.Logger) error {
	ctx := context.Background()
	st, err := opener.Open(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer st.Close()

	fetcher := metadata.New(cfg, logger)
	authenticator := auth.New(st, cfg, logger)

	var oidcClient *oidc.Client
	if cfg.HasOIDCAuth() {
		discoveryCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		oidcClient, err = oidc.NewClient(discoveryCtx, cfg.OIDCIssuer, cfg.OIDCClientID,
			cfg.OIDCClientSecret, cfg.OIDCRedirectURL, cfg.OIDCScopes)
		cancel()
		if err != nil {
			return fmt.Errorf("oidc client: %w", err)
		}
		defer oidcClient.Close()
		logger.Info("OIDC sign-in enabled", "issuer", cfg.OIDCIssuer)
	}

	apiServer, err := api.New(cfg, st, fetcher, authenticator, logger, oidcClient)
	if err != nil {
		return err
	}
	handler := apiServer.Handler

	// The notifier polls the inbox count in the background. It is stopped
	// before the store is closed, so it never queries a closed database.
	if cfg.HasNotifications() {
		notifyCtx, cancelNotify := context.WithCancel(context.Background())
		notifier := notify.New(st, cfg, logger)
		notifier.Start(notifyCtx)
		defer func() {
			cancelNotify()
			logger.Info("notifications stopped")
		}()
		logger.Info("notifications enabled",
			"threshold", cfg.NotifyThreshold,
			"tag", cfg.NotifyInboxTag,
			"check_interval", cfg.NotifyCheckEvery.String())
	}

	// The feed poller fetches the subscribed feeds in the background. It is
	// stopped before the store is closed, so it never queries a closed database.
	if cfg.HasFeeds() {
		feedCtx, cancelFeed := context.WithCancel(context.Background())
		poller := feed.New(st, feed.NewFetcher(cfg, logger), cfg, logger)
		poller.Start(feedCtx)
		defer func() {
			cancelFeed()
			logger.Info("feeds stopped")
		}()
		logger.Info("feeds enabled", "interval", cfg.FeedInterval.String())
		// The API is built before the poller exists, so the refresh endpoint
		// is told about it afterwards.
		apiServer.SetFeedRefresher(poller)
	}

	server := &http.Server{
		Addr:              cfg.ListenAddr(),
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	serveErrors := make(chan error, 1)
	go func() {
		logger.Info("media link listening", "address", cfg.ListenAddr())
		serveErrors <- server.ListenAndServe()
	}()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-serveErrors:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case received := <-signals:
		logger.Info("shutting down", "signal", received.String())
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("shutdown: %w", err)
		}
		if err := <-serveErrors; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func tokenCommand(cfg *config.Config, logger *slog.Logger, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: medialink token create|list|revoke")
	}

	st, err := opener.Open(context.Background(), cfg, logger)
	if err != nil {
		return err
	}
	defer st.Close()

	ctx := context.Background()
	switch args[0] {
	case "create":
		flags := flag.NewFlagSet("token create", flag.ContinueOnError)
		name := flags.String("name", "", "human-readable name for this token")
		subject := flags.String("subject", "", "optional subject (used by proxy/OIDC auth later)")
		scopes := flags.String("scopes", "read,write", "comma-separated scopes")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if strings.TrimSpace(*name) == "" {
			return fmt.Errorf("--name is required")
		}

		raw, hash, prefix, err := auth.Generate()
		if err != nil {
			return err
		}
		token := &model.Token{
			Name:      strings.TrimSpace(*name),
			Subject:   strings.TrimSpace(*subject),
			Prefix:    prefix,
			TokenHash: hash,
			Scopes:    splitScopes(*scopes),
		}
		if err := st.CreateToken(ctx, token); err != nil {
			return fmt.Errorf("create token: %w", err)
		}

		fmt.Fprintln(os.Stdout, "Token created. Copy it now; it will not be shown again.")
		fmt.Fprintf(os.Stdout, "  token: %s\n", raw)
		fmt.Fprintf(os.Stdout, "  id:    %s\n", token.ID)
		fmt.Fprintf(os.Stdout, "  name:  %s\n", token.Name)
		return nil

	case "list":
		tokens, err := st.ListTokens(ctx)
		if err != nil {
			return fmt.Errorf("list tokens: %w", err)
		}
		if len(tokens) == 0 {
			fmt.Fprintln(os.Stdout, "No tokens found.")
			return nil
		}
		fmt.Fprintf(os.Stdout, "%-10s %-24s %-20s %-26s %s\n", "PREFIX", "NAME", "SUBJECT", "CREATED", "STATUS")
		for _, token := range tokens {
			status := "active"
			if token.RevokedAt != nil {
				status = "revoked"
			}
			fmt.Fprintf(os.Stdout, "%-10s %-24s %-20s %-26s %s\n",
				token.Prefix, truncate(token.Name, 24), truncate(token.Subject, 20), token.CreatedAt, status)
		}
		return nil

	case "revoke":
		if len(args) < 2 {
			return fmt.Errorf("usage: medialink token revoke <prefix-or-id>")
		}
		needle := args[1]
		tokens, err := st.ListTokens(ctx)
		if err != nil {
			return fmt.Errorf("list tokens: %w", err)
		}
		var matches []model.Token
		for _, token := range tokens {
			if token.ID == needle || strings.HasPrefix(token.Prefix, needle) {
				matches = append(matches, token)
			}
		}
		if len(matches) != 1 {
			return fmt.Errorf("expected one token matching %q, found %d", needle, len(matches))
		}
		revoked, err := st.RevokeToken(ctx, matches[0].ID)
		if err != nil {
			return fmt.Errorf("revoke token: %w", err)
		}
		if !revoked {
			return fmt.Errorf("token %q was already revoked", needle)
		}
		fmt.Fprintf(os.Stdout, "Revoked token %s (%s)\n", matches[0].Prefix, matches[0].Name)
		return nil

	default:
		return fmt.Errorf("unknown token command %q", args[0])
	}
}

func splitScopes(raw string) []string {
	var out []string
	for _, scope := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(scope); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func truncate(value string, max int) string {
	if len(value) <= max {
		return value
	}
	return value[:max-1] + "…"
}

// reEnrichCommand backfills metadata for items already in the library. The
// loop itself lives in internal/reenrich; this function only parses flags,
// opens the store and prints the summary.
func reEnrichCommand(cfg *config.Config, logger *slog.Logger, args []string) error {
	if !cfg.MetadataFetchEnabled {
		return fmt.Errorf("metadata fetching is disabled; set MEDIALINK_METADATA_FETCH_ENABLED=true to run re-enrich")
	}

	flags := flag.NewFlagSet("re-enrich", flag.ContinueOnError)
	force := flags.Bool("force", false, "re-fetch items that already have a site name")
	overwrite := flags.Bool("overwrite", false, "replace existing title, description and thumbnail")
	limit := flags.Int("limit", 0, "stop after N items (0 = no limit)")
	dryRun := flags.Bool("dry-run", false, "fetch metadata but do not write changes")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *limit < 0 {
		return fmt.Errorf("--limit cannot be negative")
	}

	ctx := context.Background()
	st, err := opener.Open(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer st.Close()

	// A bulk maintenance run is a one-off operator action, so pacing is a
	// command concern rather than a new environment variable. The fetcher's
	// own semaphore caps in-flight requests; this delay keeps a long run from
	// firing at the upstream host continuously.
	result, err := reenrich.Run(ctx, st, metadata.New(cfg, logger), reenrich.Options{
		Force:     *force,
		Overwrite: *overwrite,
		Limit:     *limit,
		DryRun:    *dryRun,
		Logger:    logger,
		Delay:     100 * time.Millisecond,
	})
	if err != nil {
		return err
	}
	printReEnrichSummary(os.Stdout, result, *dryRun)
	return nil
}

func printReEnrichSummary(w io.Writer, result *reenrich.Result, dryRun bool) {
	updatedLabel := "updated"
	mediaTypeLabel := "media type updated"
	if dryRun {
		updatedLabel = "would update"
		mediaTypeLabel = "would update media type"
	}
	fmt.Fprintln(w, "Re-enrich complete.")
	fmt.Fprintf(w, "  scanned:  %d\n", result.Scanned)
	fmt.Fprintf(w, "  fetched:  %d\n", result.Fetched)
	fmt.Fprintf(w, "  %s: %d\n", updatedLabel, result.Updated)
	fmt.Fprintf(w, "  %s: %d\n", mediaTypeLabel, result.MediaTypeUpdated)
	fmt.Fprintf(w, "  skipped:  %d (no URL: %d, already has site name: %d)\n",
		result.Skipped, result.SkippedNoURL, result.SkippedEnriched)
	if len(result.Failed) == 0 {
		fmt.Fprintln(w, "  failed:   0")
		return
	}
	total := 0
	for _, count := range result.Failed {
		total += count
	}
	fmt.Fprintf(w, "  failed:   %d\n", total)
	reasons := make([]string, 0, len(result.Failed))
	for reason := range result.Failed {
		reasons = append(reasons, reason)
	}
	sort.Strings(reasons)
	for _, reason := range reasons {
		fmt.Fprintf(w, "    %s: %d\n", reason, result.Failed[reason])
	}
}

func healthcheck(cfg *config.Config) error {
	client := &http.Client{Timeout: 2 * time.Second}
	url := "http://127.0.0.1:" + strconv.Itoa(cfg.Port) + "/healthz"
	resp, err := client.Get(url)
	if err != nil {
		return fmt.Errorf("healthcheck request failed: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthcheck returned %s", resp.Status)
	}
	return nil
}
