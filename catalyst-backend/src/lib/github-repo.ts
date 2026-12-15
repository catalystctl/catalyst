/**
 * Strict GitHub owner/repo + raw-path helpers.
 * Used by egg import so user-supplied repo slugs cannot change the request host.
 */
import { fetchWithTimeout } from "./http-fetch.js";

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_EGG_REPO = "pterodactyl/game-eggs";

export function parseGithubOwnerRepo(input?: string | null): string {
	const slug = (input && input.trim()) || DEFAULT_EGG_REPO;
	if (!OWNER_REPO_RE.test(slug) || slug.includes("..")) {
		throw new Error("Invalid GitHub repository. Expected owner/repo.");
	}
	return slug;
}

export function githubRepoTreeUrl(ownerRepo: string, branch = "main"): URL {
	const slug = parseGithubOwnerRepo(ownerRepo);
	const url = new URL(
		`https://api.github.com/repos/${slug}/git/trees/${encodeURIComponent(branch)}`,
	);
	url.searchParams.set("recursive", "1");
	if (url.protocol !== "https:" || url.hostname !== "api.github.com") {
		throw new Error("Refusing non-GitHub API URL");
	}
	return url;
}

const UNSAFE_PATH_RE = /(^|\/)\.\.(\/|$)|^[\\/]|[\\:]/;

export function githubRawFileUrl(
	ownerRepo: string,
	branch: string,
	filePath: string,
): URL {
	const slug = parseGithubOwnerRepo(ownerRepo);
	if (!filePath || UNSAFE_PATH_RE.test(filePath) || filePath.includes("\0")) {
		throw new Error("Invalid repository file path");
	}
	const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
	const url = new URL(
		`https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}/${encodedPath}`,
	);
	if (url.protocol !== "https:" || url.hostname !== "raw.githubusercontent.com") {
		throw new Error("Refusing non-GitHub raw URL");
	}
	return url;
}

const GITHUB_HEADERS = {
	"User-Agent": "Catalyst-Panel",
	Accept: "application/vnd.github.v3+json",
} as const;

/**
 * Every blob path in a repository's default-branch tree. Shared by the egg
 * importers so a directory listing is fetched once per import run.
 */
export async function listRepositoryFiles(ownerRepo: string, branch = "main"): Promise<string[]> {
	const treeUrl = githubRepoTreeUrl(ownerRepo, branch);
	const res = await fetchWithTimeout(treeUrl, { headers: GITHUB_HEADERS });
	if (!res.ok) {
		throw new Error(`GitHub API returned ${res.status}`);
	}
	const data = (await res.json()) as { tree?: Array<{ type?: string; path?: string }> };
	return (data.tree || [])
		.filter((entry) => entry.type === "blob" && typeof entry.path === "string")
		.map((entry) => entry.path as string);
}

/** The raw text of one repository file (e.g. a template's README). */
export async function fetchRepositoryText(
	ownerRepo: string,
	filePath: string,
	branch = "main",
): Promise<string> {
	const rawUrl = githubRawFileUrl(ownerRepo, branch, filePath);
	const res = await fetchWithTimeout(rawUrl, { headers: { "User-Agent": "Catalyst-Panel" } });
	if (!res.ok) {
		throw new Error(`HTTP ${res.status}`);
	}
	return await res.text();
}
