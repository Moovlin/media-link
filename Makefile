GO ?= go
BINARY := bin/medialink
VERSION ?= dev
LDFLAGS := -X github.com/media-link/media-link/internal/api.Version=$(VERSION)

.PHONY: build test test-affected test-affected-dry test-affected-all test-affected-unit test-js vet fmt tidy run migrate token docker-build docker-up docker-down docker-watch docker-dev-down clean

build:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/medialink

test:
	$(GO) test ./...

# Run only the tests affected by the working-tree changes (vs HEAD).
# Go: package-level selection via the import graph plus go:embed assets.
# JS: file-level selection via the manifest in scripts/affected/manifest.json.
test-affected:
	node scripts/affected-tests.mjs

test-affected-dry:
	node scripts/affected-tests.mjs --dry-run

# The full suite. The affected-tests tool never runs this on its own.
test-affected-all:
	node scripts/affected-tests.mjs --all

# The selector's own tests, and the audit of its selection.
test-affected-unit:
	node scripts/affected/tests.mjs
	node scripts/affected/changes.test.mjs
	bash scripts/affected/audit.sh

test-js:
	npm run test:js

vet:
	$(GO) vet ./...

fmt:
	$(GO) fmt ./...

tidy:
	$(GO) mod tidy

run: build
	MEDIALINK_DB_DSN=data/medialink.db $(BINARY) serve

migrate: build
	$(BINARY) migrate

token:
	$(BINARY) token $(ARGS)

docker-build:
	docker compose build --build-arg VERSION=$(VERSION)

docker-up:
	docker compose up -d

docker-down:
	docker compose down

docker-watch:
	docker compose -f compose.yaml -f compose.dev.yaml up --watch --build

docker-dev-down:
	docker compose -f compose.yaml -f compose.dev.yaml down

clean:
	rm -rf bin data
