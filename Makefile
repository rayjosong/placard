.DEFAULT_GOAL := help

# Port for the local health check: $PORT from env, else PORT= from .env, else 3000.
PORT ?= $(shell sed -n 's/^PORT=//p' .env 2>/dev/null | tail -n1 | tr -d '\r"')
PORT := $(if $(PORT),$(PORT),3000)
COMPOSE ?= docker compose
SERVICE ?= app

.PHONY: help install env dev dev-server dev-web build start test test-e2e typecheck \
        benchmark sample-bundle up down restart restart-fast rebuild logs ps shell health

help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

##@ Setup

install: ## Install npm dependencies (workspaces: server + web)
	npm install

env: ## Create .env and providers.config.yaml from examples (never overwrites)
	@if [ -f .env ]; then echo ".env already exists, skipping"; else cp .env.example .env && echo "created .env (edit ADMIN_PASSWORD / SESSION_SECRET)"; fi
	@if [ -f providers.config.yaml ]; then echo "providers.config.yaml already exists, skipping"; else cp providers.config.example.yaml providers.config.yaml && echo "created providers.config.yaml"; fi

##@ Local development

dev: ## Run server and web in watch mode
	npm run dev

dev-server: ## Run only the server in watch mode
	npm run dev:server

dev-web: ## Run only the Vite web dev server
	npm run dev:web

build: ## Build web and server
	npm run build

start: ## Start the built server locally (run `make build` first)
	npm start

test: ## Run server and web unit tests
	npm test

test-e2e: ## Run the local DINOv2 end-to-end test
	npm run test:e2e

typecheck: ## Typecheck server and web
	npm run typecheck

benchmark: ## Run the matching benchmark (ARGS="--url ... --min-top1 90")
	npm run benchmark -- $(ARGS)

sample-bundle: ## Generate sample-bundle.zip and bench-queries/
	npm run sample-bundle

##@ Docker (production runs via docker compose)

up: ## Build and start the container in the background
	$(COMPOSE) up -d --build

down: ## Stop and remove the container (./data is kept)
	$(COMPOSE) down

restart: ## Production-style restart: rebuild image and recreate container (same as the deploy workflow)
	$(COMPOSE) up -d --build

restart-fast: ## Restart the container without rebuilding (e.g. after config changes in ./data)
	$(COMPOSE) restart $(SERVICE)

rebuild: ## Rebuild the image from scratch (--no-cache) and recreate the container
	$(COMPOSE) build --no-cache
	$(COMPOSE) up -d

logs: ## Follow container logs
	$(COMPOSE) logs -f --tail=200 $(SERVICE)

ps: ## Show container status
	$(COMPOSE) ps

shell: ## Open a shell inside the running container
	$(COMPOSE) exec $(SERVICE) sh -c 'command -v bash >/dev/null && exec bash || exec sh'

health: ## Curl the local server health endpoint
	curl -fsS http://127.0.0.1:$(PORT)/api/health && echo
