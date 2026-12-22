NPM ?= npm
NODE ?= node

.PHONY: install ui build check test test-worker test-web dev dev-web

install:
	$(NPM) ci --prefix worker
	$(NPM) ci --prefix web

ui:
	$(NPM) run build --prefix web

build: ui
	cd worker && $(NPM) exec -- wrangler deploy --dry-run --config ../wrangler.toml --outdir "$(CURDIR)/.wrangler/dry-run"

check:
	$(NPM) run typecheck --prefix worker
	$(NPM) run typecheck --prefix web
	$(NODE) --test deploy/test/*.test.mjs

test: check test-worker test-web

test-worker:
	$(NPM) test --prefix worker

test-web:
	$(NPM) test --prefix web

dev:
	$(NPM) run dev --prefix worker

dev-web:
	$(NPM) run dev --prefix web
