# Contributing to Catalyst

Thank you for your interest in contributing to Catalyst! This guide will help you get started.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Getting Started](#getting-started)
- [Development Setup](#development-setup)
- [Code Style & Conventions](#code-style--conventions)
- [Testing](#testing)
- [Submitting Changes](#submitting-changes)
- [Reporting Bugs](#reporting-bugs)
- [Feature Requests](#feature-requests)
- [Follow-ups on Closed Issues](#follow-ups-on-closed-issues)

---

## Code of Conduct

### Our Pledge

We are committed to providing a welcoming and inclusive environment for all contributors.

### Our Standards

- **Respect differing viewpoints and experiences**
- **Gracefully accept constructive criticism**
- **Focus on what is best for the community**
- **Show empathy towards other community members**

### Unacceptable Behavior

- Harassment, trolling, or discriminatory language
- Personal attacks or insulting comments
- Public or private harassment
- Publishing others' private information

### Enforcement

Project maintainers have the right to remove, edit, or reject comments, commits, code, or other contributions that do not align with this Code of Conduct.

---

## Getting Started

### First Steps

1. **Fork the repository** on GitHub
2. **Clone your fork** locally:
   ```bash
   git clone https://github.com/your-username/catalyst.git
   cd catalyst
   ```
3. **Add upstream remote**:
   ```bash
   git remote add upstream https://github.com/catalystctl/catalyst.git
   ```
4. **Create a feature branch**:
   ```bash
   git checkout -b feature/your-feature-name
   ```

### Choose Your Contribution Area

Catalyst has multiple components you can contribute to:

- **Backend (TypeScript)** - API routes, business logic, WebSocket handling
- **Frontend (React)** - UI components, pages, state management
- **Agent (Rust)** - Container operations, file management, metrics
- **Documentation** - Guides, API docs, tutorials
- **Tests** - Unit tests, integration tests, E2E tests

---

## Development Setup

### Prerequisites

- **Node.js 22** (with `pnpm`; CI and the Docker images use 22, the packages declare `>=20`) - For backend and frontend
- **Rust 1.95** (toolchain pin in `catalyst-agent/rust-toolchain.toml`) - For agent development
- **Docker & Docker Compose** (or Podman) - For local development
- **PostgreSQL 16** - Database (or use `pnpm run dev:infra`)
- **Git** - Version control

### Backend Setup

Install once from the repository root — the pnpm workspace covers backend,
frontend and `packages/*`:

```bash
pnpm install

cd catalyst-backend

# Copy environment file
cp .env.example .env
# Edit .env with your settings

# Initialize database (PostgreSQL + Redis: `pnpm run dev:infra` from the root)
pnpm run db:push
pnpm run db:seed

# Start development server
pnpm run dev
```

Backend runs on **http://localhost:3000**

**Key Commands:**
```bash
pnpm run dev          # Start dev server with watch
pnpm run build        # Compile TypeScript
pnpm start            # Start production server (from catalyst-backend/)
pnpm run lint         # Run ESLint (`pnpm run lint` from the repo root runs every package)
pnpm run lint -- --fix # Auto-fix linting issues
pnpm run db:studio    # Open Prisma Studio GUI
pnpm run db:migrate   # Create versioned migration
pnpm run db:generate  # Regenerate Prisma client
```

### Frontend Setup

```bash
cd catalyst-frontend

# Copy environment file
cp .env.example .env
# Edit .env with backend URL (http://localhost:3000)

# Start development server
pnpm run dev
```

Frontend runs on **http://localhost:5173**

**Key Commands:**
```bash
pnpm run dev          # Start dev server
pnpm run build        # Build production bundle
pnpm run preview      # Preview production build
pnpm run lint         # Run ESLint
pnpm run lint -- --fix # Auto-fix linting issues
pnpm run format       # Format with Prettier
pnpm run test         # Run Vitest tests
pnpm run test:e2e    # Run Playwright E2E tests
```

### Agent Setup

```bash
cd catalyst-agent

# Build for development
cargo build

# Build for production (optimized)
cargo build --release

# Run tests
cargo test

# Run linter
cargo clippy

# Format code
cargo fmt
```

### Start All Services Locally

**Option A - dev compose stack (recommended).** Postgres, Redis, the backend
(`tsx --watch`) and the frontend (Vite + HMR) run in containers with the repo
bind-mounted, so edits reload without a rebuild.

```bash
pnpm run dev:stack          # start; creates catalyst-docker/.env.dev, waits for the API
pnpm run dev:stack:logs     # follow logs (add a service name to narrow)
pnpm run dev:stack:down     # stop (keeps the database)
pnpm run dev:stack:help     # build, rebuild, reset, shell, run, test, seed, migrate, studio, env
```

Panel **http://localhost:5173**, API **http://localhost:3000**. Host ports are
resolved automatically: a busy default moves to the next free port and is
remembered in `catalyst-docker/.env.dev` (a port you set yourself is never
moved). The stack has its own project name and volumes, so it can run next to
`catalyst-docker/docker-compose.yml`. Rebuild the image only when a dependency
changes (`pnpm run dev:stack:build`). On a fresh database, create the admin with
`pnpm run dev:stack:seed:admin` - or use the panel's first-run Setup wizard.

**Option B - host processes with containerized infra.**

```bash
# Start database services (PostgreSQL + Redis)
pnpm run dev:infra

# Start backend (terminal 1)
cd catalyst-backend && pnpm run dev

# Start frontend (terminal 2)
cd catalyst-frontend && pnpm run dev

# Optional: Start agent (terminal 3)
cd catalyst-agent && cargo run
```

The Rust agent is not part of the dev stack: it manages game servers on a node
and needs root, containerd and a `config.toml` generated by `pnpm run db:seed`.
Run it on the host (`pnpm run dev:agent`) or through
`catalyst-docker/docker-compose.test.yml`.

---

## Code Style & Conventions

### Backend (TypeScript)

**General Rules:**
- Use **TypeScript** strictly (avoid `any`)
- Follow **functional programming** patterns where appropriate
- Use **async/await** for async operations
- Handle errors explicitly (no silent failures)

**Naming Conventions:**
- **Files:** kebab-case (`api-keys.ts`)
- **Variables/Functions:** camelCase (`getUserById`)
- **Classes/Types:** PascalCase (`User`, `UserProfile`)
- **Constants:** UPPER_SNAKE_CASE (`MAX_RETRIES`)
- **Interfaces:** PascalCase, no prefix (`User`)

**Code Structure:**
```typescript
// 1. Imports
import { z } from 'zod';
import { prisma } from '../lib/prisma';

// 2. Types/Interfaces
interface CreateUserRequest {
  email: string;
  password: string;
}

// 3. Constants
const MAX_RETRIES = 3;

// 4. Functions
export async function createUser(data: CreateUserRequest) {
  // Implementation
}

// 5. Exports
export { createUser, MAX_RETRIES };
```

**Error Handling:**
```typescript
try {
  const result = await someAsyncOperation();
  return result;
} catch (error) {
  log.error(error, 'Failed to perform operation');
  throw new InternalServerError('Operation failed');
}
```

**Validation:**
```typescript
import { z } from 'zod';

const CreateUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

type CreateUserInput = z.infer<typeof CreateUserSchema>;
```

### Frontend (React + TypeScript)

**Component Structure:**
```typescript
import { useState, useEffect } from 'react';
import { useQuery } from '@/csync';

interface ComponentProps {
  id: string;
  title?: string;
}

export function MyComponent({ id, title }: ComponentProps) {
  const [value, setValue] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['item', id],
    queryFn: () => fetchItem(id),
  });

  if (isLoading) return <div>Loading...</div>;
  if (error) return <div>Error loading item</div>;

  return <div>{data?.name}</div>;
}
```

**Hooks:**
- Custom hooks in `src/hooks/` directory
- Prefix custom hooks with `use` (`useServers`, `useNodeHealth`)
- Return `{ data, isLoading, error, refetch }` pattern

**State Management:**
- Use **Catalyst Sync (`@/csync`)** for server state
- Use **Zustand** for global client state
- Keep component state local when possible

**Styling:**
- Use **Tailwind CSS** utility classes
- Use **Radix UI** for accessible components
- Keep components simple and composable

### Agent (Rust)

**General Rules:**
- Use **async/await** for async operations
- Handle errors with `Result<T, E>` where appropriate
- Use `?` operator for error propagation

**Naming Conventions:**
- **Files:** snake_case (`file_manager.rs`)
- **Variables/Functions:** snake_case (`get_container_status`)
- **Types/Structs:** PascalCase (`ContainerStatus`)
- **Constants:** UPPER_SNAKE_CASE (`MAX_RETRIES`)
- **Traits:** PascalCase (`MessageHandler`)

**Code Structure:**
```rust
// 1. Imports
use tokio::net::TcpListener;

// 2. Constants/Types
const MAX_RETRIES: u32 = 3;

struct ContainerManager {
    // Fields
}

// 3. Implementations
impl ContainerManager {
    pub async fn new() -> Result<Self, AgentError> {
        // Implementation
    }
}
```

**Error Handling:**
```rust
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("Container not found: {0}")]
    ContainerNotFound(String),

    #[error("Runtime error: {0}")]
    RuntimeError(String),
}

pub async fn start_container(id: &str) -> Result<(), AgentError> {
    // Implementation with ? operator
}
```

---

## Testing

### Backend Tests

**Unit Tests:**
```typescript
// src/__tests__/my-feature.test.ts
import { describe, it, expect } from 'vitest';
import { ServerStateMachine } from '../services/state-machine';
import { ServerState } from '../shared-types';

describe('state machine', () => {
  it('allows stopped -> starting', () => {
    expect(ServerStateMachine.canTransition(ServerState.STOPPED, ServerState.STARTING)).toBe(true);
  });
});
```

**Run Backend Tests:**
```bash
cd catalyst-backend
pnpm run test
```

### Frontend Tests

**Component Tests:**
```typescript
// src/components/__tests__/MyComponent.test.tsx
import { render, screen } from '@testing-library/react';
import { MyComponent } from '../MyComponent';

describe('MyComponent', () => {
  it('renders with correct text', () => {
    render(<MyComponent title="Click me" />);
    expect(screen.getByText('Click me')).toBeInTheDocument();
  });
});
```

**Run Frontend Tests:**
```bash
cd catalyst-frontend
pnpm exec vitest run
```

### Agent Tests

**Unit Tests:**
```rust
// src/runtime_manager/mod.rs
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_create_container() {
        let manager = ContainerManager::new().await.unwrap();
        let result = manager.create_container("test").await;
        assert!(result.is_ok());
    }
}
```

**Run Agent Tests:**
```bash
cd catalyst-agent
cargo test
```

### E2E Tests

Catalyst uses bash scripts for comprehensive E2E testing.

**Run All E2E Tests:**
```bash
cd tests
./run-all-tests.sh
```

**Run Specific Test Suite:**
```bash
cd tests
./01-auth.test.sh
./04-servers.test.sh
```
Test files live in `tests/` (numbered bash suites) and `catalyst-backend/src/__tests__/` (Vitest). Frontend E2E uses Playwright (`pnpm run test:e2e` in `catalyst-frontend/`; `pnpm test` there runs Vitest in watch mode, so CI uses `vitest run`).

**Quick Smoke Tests:**
```bash
# From project root
pnpm run dev:infra      # postgres+redis via podman-compose/docker compose fallback
pnpm run dev            # backend :3000 + frontend :5173 (host processes)

# or the whole stack in containers, hot-reloading
pnpm run dev:stack
pnpm run dev:stack:test # unit tests in the same image, against the dev database
```

---

## Submitting Changes

### Before Submitting

Run the CI gates for every area you touched — the command table is in
[AGENTS.md](AGENTS.md#verify-before-claiming-something-works). Locally you can
run the `--fix` / `cargo fmt` variants first; CI runs the check variants.

### Commit Guidelines

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <subject>

<body>

<footer>
```

**Types:**
- `feat` - New feature
- `fix` - Bug fix
- `docs` - Documentation changes
- `style` - Code style changes (formatting)
- `refactor` - Code refactoring
- `perf` - Performance improvements
- `test` - Adding or updating tests
- `chore` - Maintenance tasks

**Examples:**
```
feat(backend): add server transfer API

Implements server-to-node transfer with automatic backup
creation and rollback on failure.

Closes #123
```

```
fix(frontend): resolve console WebSocket reconnection issue

Fixed race condition in WebSocket store that prevented
reconnection after network failure.
```

### Pull Request Process

1. **Update your branch:**
   ```bash
   git fetch upstream
   git rebase upstream/main
   ```

2. **Push to your fork:**
   ```bash
   git push origin feature/your-feature-name
   ```

3. **Create Pull Request:**
   - Go to GitHub and create PR
   - Fill in PR template
   - Link related issues
   - Add screenshots for UI changes

4. **Respond to review feedback:**
   - Address all review comments
   - Update PR as needed
   - Request re-review when done

### PR Checklist

- [ ] Code follows project conventions
- [ ] Linters pass without warnings
- [ ] Tests pass (unit + integration + E2E)
- [ ] Documentation updated
- [ ] Commit messages follow conventional commits
- [ ] PR description clearly explains changes
- [ ] Related issues linked

---

## Reporting Bugs

### Before Reporting

1. **Search existing issues** - Check if bug is already reported
2. **Check documentation** - Ensure it's not a configuration issue
3. **Test on latest version** - Verify bug still exists

Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md) and include:

- what you expected vs. what happened, and the steps to reproduce;
- your environment: OS, Node.js version, Rust version, Catalyst version;
- relevant backend/agent logs (redact secrets) — `bash catalyst-docker/diagnose.sh`
  produces a redacted bundle for panel problems.

---

## Feature Requests

Use the [feature request template](.github/ISSUE_TEMPLATE/feature_request.md).
Say what problem you are trying to solve and what you want instead, and search
open issues first so duplicates can be merged.

---

## Follow-ups on Closed Issues

A closed issue means its change has shipped; comments added afterwards are not
tracked as pending work. Where a follow-up goes depends on what it is:

- **The fix looks incomplete, or the same problem is back** — comment on the
  original issue and name the version you tested. A maintainer reopens it when
  it is the same defect, so the history stays in one place.
- **A related proposal that needs its own decision** — a different behaviour,
  a wider scope, a new option — open a **new issue** that links back to the
  closed one. It gets its own discussion and can be tracked on its own.
- **A question that is not about the fix** — open a new issue or ask on Discord.

If a comment on a closed issue gets no reply within a week or so, open a new
issue that links to it rather than letting the point sit unread. When closing
an issue, maintainers name the obvious next step in the closing reply and
where it should go (for example "the opt-in case belongs in a new issue").

---

## Development Guidelines

### Backend Development

**Adding API Endpoints:**

1. Define request/response schemas with Zod
2. Add route handler in `src/routes/`
3. Guard it with `requireAuthAndPermission` (or a server-scoped access check) for protected routes
4. Write unit tests
5. Update API documentation

**Example:**
```typescript
// src/routes/servers.ts
import { requireAuthAndPermission } from '../middleware/auth';

const StartServerSchema = z.object({
  serverId: z.string(),
});

app.post('/api/servers/:id/start',
  { onRequest: requireAuthAndPermission(prisma, 'server.start', 'id') },
  async (request, reply) => {
    const { serverId } = StartServerSchema.parse(request.params);
    // Implementation
  }
);
```

Server-scoped routes additionally run `ensureServerAccess`
(`src/routes/servers/_helpers.ts`) or the private `ensurePowerAccess`
(`src/routes/servers/power.ts`); both resolve owner, explicit `ServerAccess`
grants, roles and node access through `src/lib/server-access.ts`.

**Database Changes:**

1. Update `prisma/schema.prisma`
2. Run `pnpm run db:migrate`
3. Regenerate client: `pnpm run db:generate`
4. Update affected services

### Frontend Development

**Adding Pages:**

1. Create page component in `src/pages/`
2. Add the route where the app's routes are declared (`src/App.tsx`)
3. Create data fetching hooks in `src/hooks/`
4. Write component tests

**Example:**
```typescript
// src/pages/ServersPage.tsx
import { useServers } from '../hooks/useServers';

export function ServersPage() {
  const { data: servers, isLoading } = useServers();

  if (isLoading) return <div>Loading...</div>;
  return <ServerList servers={servers} />;
}
```

### Agent Development

**Adding Message Handlers:**

1. Define message type in WebSocket protocol
2. Add handler in `websocket_handler/`
3. Implement logic in appropriate service
4. Write tests

**Example:**
```rust
// src/websocket_handler/backup.rs
async fn handle_backup_request(&self, msg: BackupRequest) -> Result<(), AgentError> {
    self.runtime_manager.create_backup(&msg.server_id).await?;
    self.send_message(BackupSuccess { server_id: msg.server_id }).await?;
    Ok(())
}
```

---

## Documentation Contributions

We welcome documentation improvements! Areas that need help:

- **Getting Started Guide** - Improve setup instructions
- **API Documentation** - Add examples and clarify endpoints
- **Tutorials** - Write guides for common tasks
- **Architecture Docs** - Explain design decisions
- **Translation** - Translate documentation to other languages

### Contributing translations (panel UI)

The panel UI is localized with i18next. Catalogs live in
`catalyst-frontend/src/i18n/locales/<locale>/<namespace>.json`. Adding or
completing a language is pure JSON editing — no React knowledge required — and
untranslated keys automatically fall back to English, so a partial translation
is safe to merge.

See **[AGENTS.md](AGENTS.md#i18n-rules)** for the namespace layout, key
conventions and the exact workflow (including `pnpm i18n:status`, which lists
the keys still awaiting translation).

### Documentation Style

- Use **clear, simple language**
- Include **code examples** where helpful
- Add **screenshots** for UI-related docs
- Keep **examples up-to-date**
- Use **consistent formatting**

---

## Getting Help

### Resources

- **Documentation:** [docs.catalystctl.com](https://docs.catalystctl.com) ([source](https://github.com/catalystctl/catalyst-doc) — standalone repo, clone it next to this checkout to edit docs)
- **Architecture:** [DESIGN.md](DESIGN.md) for the panel's visual contract; `AGENTS.md` for repo layout
- **API Reference:** [generated OpenAPI](https://docs.catalystctl.com/api/reference/) (`pnpm --filter catalyst-backend run openapi:export`)

### Community

**Official support channels are GitHub Issues and Discord only.**

- **[GitHub Issues](https://github.com/catalystctl/catalyst/issues):** Report bugs, request features
- **[Discord](https://discord.gg/mybxhmru3y):** Real-time chat with the community

### Good First Issues

Look for issues labeled `good first issue` if you're new to the project.

---

## License

By contributing to Catalyst, you agree that your contributions will be licensed under the GPLv3 License (see `LICENSE`).

---

**Thank you for contributing to Catalyst! 🎉**
