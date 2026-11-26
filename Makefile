GO ?= go
BINARY := bin/medialink
VERSION ?= dev
LDFLAGS := -X github.com/media-link/media-link/internal/api.Version=$(VERSION)

.PHONY: build test vet fmt tidy run migrate token docker-build docker-up docker-down docker-watch docker-dev-down clean

build:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/medialink

test:
	$(GO) test ./...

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
