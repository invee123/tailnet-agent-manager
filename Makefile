.PHONY: install dev build typecheck lint test start clean launchd-install launchd-uninstall systemd-user-install

install:
	npm install

dev:
	npm run dev

build:
	npm run build

typecheck:
	npm run typecheck

lint:
	npm run lint

test:
	npm test

start:
	npm start

clean:
	rm -rf packages/*/dist packages/*/*.tsbuildinfo packages/frontend/.vite .test-tmp

launchd-install:
	./deploy/launchd/install.sh

launchd-uninstall:
	./deploy/launchd/uninstall.sh

systemd-user-install:
	./deploy/systemd/install-user.sh
