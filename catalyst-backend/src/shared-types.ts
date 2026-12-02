/**
 * Catalyst - Shared Type Definitions
 * Client <-> Backend <-> Agent communication protocol
 */

import {
  AdminErrorCodes,
  AuthErrorCodes,
  CommonErrorCodes,
  InfrastructureErrorCodes,
  ServerErrorCodes,
  type ErrorCode,
} from "./lib/error-codes/index.js";

export type { ErrorCode };

// ============================================================================
// ENUMS & CONSTANTS
// ============================================================================

export enum ServerState {
  STOPPED = "stopped",
  INSTALLING = "installing",
  STARTING = "starting",
  RUNNING = "running",
  STOPPING = "stopping",
  CRASHED = "crashed",
  SUSPENDED = "suspended",
  ARCHIVED = "archived",
  ERROR = "error",
  RESTORING = "restoring",
  CREATING_BACKUP = "creating_backup",
  TRANSFERRING = "transferring",
  CLONING = "cloning",
  /** Running container failed its TCP port probe (agent-emitted). */
  UNHEALTHY = "unhealthy",
}

export enum NetworkMode {
  HOST = "host",
  BRIDGE = "bridge",
}

/**
 * How server CPU usage is rendered, panel-wide or per user.
 *
 * The stored metric (ServerMetrics.cpuPercent) is per core: 100 is one fully
 * busy core and the ceiling is allocatedCpuCores * 100. These are three ways of
 * reading that one number:
 *   cores   — "2.6 / 4 cores"
 *   perCore — "260%"   (one core = 100%)
 *   share   — "65%"    (share of the server's whole allocation)
 *
 * Keep in step with the frontend's CpuDisplayFormat (utils/cpu.ts).
 */
export const CPU_DISPLAY_FORMATS = ["cores", "perCore", "share"] as const;
export type CpuDisplayFormat = (typeof CPU_DISPLAY_FORMATS)[number];
export const DEFAULT_CPU_DISPLAY_FORMAT: CpuDisplayFormat = "cores";

export enum Permission {
  // Server permissions
  SERVER_START = "server.start",
  SERVER_STOP = "server.stop",
  SERVER_READ = "server.read",
  SERVER_CREATE = "server.create",
  SERVER_DELETE = "server.delete",
  SERVER_SUSPEND = "server.suspend",
  SERVER_TRANSFER = "server.transfer",
  SERVER_SCHEDULE = "server.schedule",
  SERVER_UPDATE = "server.update",
  SERVER_STARTUP = "server.startup",
  SERVER_RESOURCES = "server.resources",
  SERVER_INSTALL = "server.install",
  SERVER_REINSTALL = "server.reinstall",
  SERVER_REBUILD = "server.rebuild",
  SERVER_CLONE = "server.clone",
  SERVER_KILL = "server.kill",
  SERVER_NETWORK = "server.network",
  SERVER_STORAGE = "server.storage",
  SERVER_ARCHIVE = "server.archive",
  SERVER_MIGRATE = "server.migrate",
  // Node permissions
  NODE_READ = "node.read",
  NODE_CREATE = "node.create",
  NODE_UPDATE = "node.update",
  NODE_DELETE = "node.delete",
  NODE_VIEW_STATS = "node.view_stats",
  NODE_MANAGE_ALLOCATION = "node.manage_allocation",
  NODE_ASSIGN = "node.assign",
  NODE_SERVER_MANAGE = "node.server_manage",
  NODE_AGENT_CONTROL = "node.agent_control",
  // Location permissions
  LOCATION_READ = "location.read",
  LOCATION_CREATE = "location.create",
  LOCATION_UPDATE = "location.update",
  LOCATION_DELETE = "location.delete",
  // Template permissions
  TEMPLATE_READ = "template.read",
  TEMPLATE_CREATE = "template.create",
  TEMPLATE_UPDATE = "template.update",
  TEMPLATE_DELETE = "template.delete",
  // User management permissions
  USER_READ = "user.read",
  USER_CREATE = "user.create",
  USER_UPDATE = "user.update",
  USER_DELETE = "user.delete",
  USER_BAN = "user.ban",
  USER_UNBAN = "user.unban",
  USER_SET_ROLES = "user.set_roles",
  // Role management permissions
  ROLE_READ = "role.read",
  ROLE_CREATE = "role.create",
  ROLE_UPDATE = "role.update",
  ROLE_DELETE = "role.delete",
  // Backup permissions
  BACKUP_READ = "backup.read",
  BACKUP_CREATE = "backup.create",
  BACKUP_DELETE = "backup.delete",
  BACKUP_RESTORE = "backup.restore",
  BACKUP_DOWNLOAD = "backup.download",
  BACKUP_PIN = "backup.pin",
  // File and console permissions
  FILE_READ = "file.read",
  FILE_WRITE = "file.write",
  CONSOLE_READ = "console.read",
  CONSOLE_WRITE = "console.write",
  // Database permissions
  DATABASE_CREATE = "database.create",
  DATABASE_READ = "database.read",
  DATABASE_DELETE = "database.delete",
  DATABASE_ROTATE = "database.rotate",
  // Alert permissions
  ALERT_READ = "alert.read",
  ALERT_CREATE = "alert.create",
  ALERT_UPDATE = "alert.update",
  ALERT_DELETE = "alert.delete",
  // Admin permissions
  ADMIN_READ = "admin.read",
  ADMIN_WRITE = "admin.write",
  // API Key management
  APIKEY_MANAGE = "apikey.manage",
  APIKEY_READ = "apikey.read",
  APIKEY_WRITE = "apikey.write",
  // Server content management (mods / plugins)
  MODS_MANAGE = "mods.manage",
  PLUGINS_MANAGE = "plugins.manage",
  // Panel operations
  MIGRATION_MANAGE = "migration.manage",
  UPDATE_TRIGGER = "update.trigger",
  DIAGNOSTICS_DOWNLOAD = "diagnostics.download",
}

// ============================================================================
// SERVER TEMPLATE SYSTEM
// ============================================================================

export interface EnvironmentVariable {
  name: string;
  description?: string;
  default: string;
  required: boolean;
  input?: "text" | "number" | "select" | "checkbox";
  rules?: string[];
  /** Value written when a checkbox is on/off; `1`/`0` for imported eggs. */
  trueValue?: string;
  falseValue?: string;
}

export interface TemplateImageOption {
  name: string;
  label?: string;
  image: string;
}

type ModManagerTarget = "mods" | "datapacks" | "modpacks";
type ModManagerProvider =
  | string
  | {
      id: string;
      label?: string;
      game?: string;
      targets?: ModManagerTarget[];
      curseforge?: {
        gameId?: string | number;
        gameSlug?: string;
        classIds?: Partial<Record<ModManagerTarget, string | number>>;
        classSlugs?: Partial<Record<ModManagerTarget, string>>;
        modLoaderMap?: Record<string, string | number>;
      };
    };

/**
 * Optional game/runtime behavior declared by a template (issue #394).
 * The agent keeps enforcing resource limits, ownership and isolation; these
 * fields only control conveniences that used to be hard-coded.
 */
export interface TemplateRuntimePolicy {
  /** Directories created under the server data dir before launch. */
  directories?: string[];
  /** JVM heap/cgroup policy. `enabled: false` opts out of the Java fix. */
  javaMemory?: {
    enabled?: boolean;
    xmsMb?: number;
    xmsPercent?: number;
  };
  /** Minecraft EULA prompt handling. */
  eula?: {
    enabled?: boolean;
  };
  /** SteamCMD self-update retry behavior during installation. */
  steamcmd?: {
    retryOnSelfUpdate?: boolean;
    maxAttempts?: number;
  };
  /** Whether missing STEAM_COMPAT_* variables get legacy /data defaults. */
  steamCompat?: {
    implicitDefaults?: boolean;
  };
}

export interface ServerTemplate {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  image: string;
  images?: TemplateImageOption[];
  defaultImage?: string;
  installImage?: string;
  startup: string;
  stopCommand: string;
  sendSignalTo: "SIGTERM" | "SIGKILL";
  variables: EnvironmentVariable[];
  installScript?: string;
  supportedPorts: number[];
  allocatedMemoryMb: number;
  allocatedCpuCores: number;
  features?: {
    restartOnExit?: boolean;
    maxInstances?: number;
    iconUrl?: string;
    modManager?: {
      providers: ModManagerProvider[];
      targets?: ModManagerTarget[];
      paths?: {
        mods?: string;
        datapacks?: string;
        modpacks?: string;
      };
    };
    pluginManager?: {
      providers: string[];
      paths?: {
        plugins?: string;
      };
    };
    /** Template-declared runtime policy (issue #394). */
    runtime?: TemplateRuntimePolicy;
  };
}

export interface ServerInstance {
  id: string;
  uuid: string;
  name: string;
  description?: string;
  templateId: string;
  nodeId: string;
  ownerId: string;
  status: ServerState;
  allocatedMemoryMb: number;
  allocatedCpuCores: number;
  allocatedDiskMb: number;
  /** Canonical cpuset list the container is pinned to; null/absent = any CPU. */
  cpuAffinity?: string | null;
  container: {
    id: string;
    name: string;
  };
  networking: {
    mode: NetworkMode;
    primaryPort: number;
    primaryIp?: string;
    portBindings: Record<number, number>; // container port -> host port
  };
  environment: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================================================
// NODE MANAGEMENT
// ============================================================================

export interface Node {
  id: string;
  name: string;
  description?: string;
  hostname: string;
  publicAddress: string;
  maxMemoryMb: number;
  maxCpuCores: number;
  memoryOverallocatePercent: number;
  cpuOverallocatePercent: number;
  isOnline: boolean;
  lastSeenAt?: Date;
  createdAt: Date;
}

export interface NodeHealth {
  cpuPercent: number;
  memoryUsageMb: number;
  memoryTotalMb: number;
  uptime: number;
  containerCount: number;
  diskUsageMb: number;
  diskTotalMb: number;
}

// ============================================================================
// WEBSOCKET EVENTS
// ============================================================================

export namespace WsEvent {
  // CLIENT -> BACKEND -> AGENT
  export interface ServerControl {
    action: "start" | "stop" | "kill" | "restart" | "reboot";
    serverId: string;
  }

  export interface ConsoleInput {
    serverId: string;
    serverUuid?: string;
    data: string;
  }

  export interface FileOperation {
    type: "read" | "write" | "delete" | "list" | "compress" | "decompress";
    serverId: string;
    path: string;
    data?: string | Buffer;
    options?: Record<string, any>;
  }

  // AGENT -> BACKEND -> CLIENT
  export interface ConsoleOutput {
    serverId: string;
    timestamp: number;
    data: string;
    stream: "stdout" | "stderr";
  }

  export interface ServerStateUpdate {
    serverId: string;
    state: ServerState;
    timestamp: number;
    reason?: string;
    portBindings?: Record<number, number>;
    exitCode?: number;
  }

  export interface HealthReport {
    nodeId: string;
    health: NodeHealth;
    timestamp: number;
  }

  export interface FileOperationResponse {
    requestId: string;
    success: boolean;
    data?: any;
    error?: string;
  }

  // AUTH
  export interface NodeHandshake {
    type: "node_handshake";
    token: string;
    nodeId: string;
    tokenType?: "api_key";
  }

  export interface NodeHandshakeResponse {
    type: "node_handshake_response";
    success: boolean;
    cert?: string;
    key?: string;
    backendAddress?: string;
  }
}

// ============================================================================
// API RESPONSES
// ============================================================================

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

// ============================================================================
// AUTHENTICATION
// ============================================================================

export interface JwtPayload {
  userId: string;
  email: string;
  username: string;
  permissions: Permission[];
  exp: number;
}

export interface DeploymentTokenPayload {
  nodeId: string;
  apiKey?: string;
  exp: number;
}

// ============================================================================
// RBAC TYPES
// ============================================================================

export interface ScopedPermission {
  permission: string;
  resourceId?: string;
}

export interface Role {
  id: string;
  name: string;
  description?: string;
  permissions: string[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface RoleCreateInput {
  name: string;
  description?: string;
  permissions: string[];
}

export interface RoleUpdateInput {
  name?: string;
  description?: string;
  permissions?: string[];
}

// ============================================================================
// ERROR TYPES
// ============================================================================

export class CatalystError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode: number = 500
  ) {
    super(message);
    this.name = "CatalystError";
  }
}

export const ErrorCodes = {
  // sphinx:ignore hardcoded-secret - error code enum, not a credential
  ...CommonErrorCodes,
  ...AuthErrorCodes,
  ...ServerErrorCodes,
  ...InfrastructureErrorCodes,
  ...AdminErrorCodes,
} as const;
