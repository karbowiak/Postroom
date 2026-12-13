CARGO ?= cargo
WATCHEXEC ?= watchexec
ARGS ?=

POSTROOM_CLI = $(CARGO) run --quiet --locked --bin postroom-server --

.PHONY: cli serve dev
cli:
	@cd backend && $(POSTROOM_CLI) $(ARGS)

serve:
	@cd backend && $(POSTROOM_CLI) serve --all $(ARGS)

dev:
	@cd backend && exec $(WATCHEXEC) --restart --debounce 500ms \
		--stop-signal SIGTERM --stop-timeout 30s --shell=none \
		--watch-non-recursive . --watch src --watch migrations --exts rs,sql,toml,lock \
		-- $(POSTROOM_CLI) serve --all $(ARGS)
