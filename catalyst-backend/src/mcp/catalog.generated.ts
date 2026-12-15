/**
 * GENERATED FILE — do not edit by hand.
 * Source: packages/mcp-server/src/catalog.ts (+ catalog-data.ts).
 * Regenerate: pnpm --filter @catalyst/mcp-server run catalog:export
 *
 * The parity test in packages/mcp-server/src/__tests__/catalog-parity.test.ts
 * fails when this file drifts from the canonical catalog.
 */
export const MCP_TOOL_CATALOG = [
 {
  "name": "panel_health",
  "title": "Panel Health",
  "category": "Meta",
  "description": "Check whether the Catalyst panel is reachable (unauthenticated /health probe).",
  "method": "GET",
  "path": "/health",
  "panelScoped": true,
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Panel Health",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "whoami",
  "title": "Who Am I",
  "category": "Meta",
  "description": "Show the identity and effective permissions of the calling API key (GET /api/auth/me).",
  "method": "GET",
  "path": "/auth/me",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Who Am I",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_dashboard_stats",
  "title": "Get Dashboard Stats",
  "category": "Meta",
  "description": "Panel-wide counts for servers, nodes, and alerts (GET /api/dashboard/stats).",
  "method": "GET",
  "path": "/dashboard/stats",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Dashboard Stats",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_recent_activity",
  "title": "Get Recent Activity",
  "category": "Meta",
  "description": "Recent audit-log activity for the dashboard (GET /api/dashboard/activity).",
  "method": "GET",
  "path": "/dashboard/activity",
  "queryKeys": [
   "limit"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "limit": {
     "description": "Number of events (max 20)",
     "type": "integer",
     "minimum": 1,
     "maximum": 20
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Recent Activity",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_permissions_catalog",
  "title": "List Permissions Catalog",
  "category": "Meta",
  "description": "Full permission catalog used by API keys and roles (GET /api/admin/api-keys/permissions-catalog).",
  "method": "GET",
  "path": "/admin/api-keys/permissions-catalog",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Permissions Catalog",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_my_permissions",
  "title": "Get My Permissions",
  "category": "Meta",
  "description": "Effective permissions of the calling API key owner (GET /api/admin/api-keys/my-permissions).",
  "method": "GET",
  "path": "/admin/api-keys/my-permissions",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get My Permissions",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_servers",
  "title": "List Servers",
  "category": "Servers",
  "description": "List servers visible to the API key (GET /api/servers). Supports offset pagination and live metrics.",
  "method": "GET",
  "path": "/servers",
  "queryKeys": [
   "offset",
   "limit",
   "withMetrics"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "offset": {
     "description": "Servers to skip, for pagination",
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "limit": {
     "description": "Page size, 1-500 (default 50)",
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "withMetrics": {
     "description": "Include live resource metrics",
     "type": "boolean"
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Servers",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_server",
  "title": "Get Server",
  "category": "Servers",
  "description": "Full details for one server (GET /api/servers/:id).",
  "method": "GET",
  "path": "/servers/:serverId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Server",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_server",
  "title": "Create Server",
  "category": "Servers",
  "description": "Create a game server (POST /api/servers). Needs templateId, nodeId, locationId, primaryPort, and all three resource allocations. Get locationId from list_locations, nodeId from list_nodes, templateId from list_templates.",
  "method": "POST",
  "path": "/servers",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 100,
     "pattern": "^[a-zA-Z0-9\\-_ .()&']+$",
     "description": "Server name: 1-100 letters, numbers, spaces, hyphens, underscores, dots, parentheses, ampersands, apostrophes"
    },
    "templateId": {
     "type": "string"
    },
    "nodeId": {
     "type": "string"
    },
    "locationId": {
     "type": "string",
     "description": "Location ID from list_locations (required)"
    },
    "primaryPort": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535,
     "description": "Primary port players connect on, e.g. 25565"
    },
    "allocatedMemoryMb": {
     "type": "integer",
     "minimum": 512,
     "maximum": 131072,
     "description": "Memory allocation in MB (512-131072)"
    },
    "allocatedCpuCores": {
     "type": "integer",
     "minimum": 1,
     "maximum": 128,
     "description": "CPU allocation in whole cores (1-128)"
    },
    "cpuAffinity": {
     "description": "CPU pin mask in cpuset form (e.g. \"0-3,6\"); must name at least allocatedCpuCores CPUs",
     "anyOf": [
      {
       "type": "string",
       "maxLength": 512
      },
      {
       "type": "null"
      }
     ]
    },
    "allocatedDiskMb": {
     "type": "integer",
     "minimum": 1024,
     "maximum": 1048576,
     "description": "Disk allocation in MB (1024-1048576)"
    },
    "description": {
     "type": "string",
     "maxLength": 500
    },
    "ownerId": {
     "description": "Owner user ID (admin only)",
     "type": "string"
    },
    "environment": {
     "description": "Template variable overrides (values coerced to strings, max 4096 chars)",
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {
      "anyOf": [
       {
        "type": "string",
        "maxLength": 4096
       },
       {
        "type": "number"
       },
       {
        "type": "boolean"
       },
       {
        "type": "null"
       }
      ],
      "x-catalyst-coerce-string": true,
      "x-catalyst-max-length": 4096
     }
    },
    "portBindings": {
     "description": "Container port → host port map",
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {
      "type": "integer",
      "minimum": 1,
      "maximum": 65535
     }
    },
    "primaryIp": {
     "description": "Static IP (macvlan mode only)",
     "type": "string"
    },
    "allocationId": {
     "description": "Node allocation to claim (host mode)",
     "type": "string"
    },
    "backupAllocationMb": {
     "type": "integer",
     "minimum": 0,
     "maximum": 1048576
    },
    "databaseAllocation": {
     "type": "integer",
     "minimum": 0,
     "maximum": 1024,
     "description": "Database storage allocation in MB (0-1024)"
    },
    "networkMode": {
     "description": "Defaults to mc-lan-static",
     "type": "string",
     "enum": [
      "bridge",
      "macvlan",
      "host",
      "mc-lan-static",
      "mc-lan-dynamic"
     ]
    }
   },
   "required": [
    "name",
    "templateId",
    "nodeId",
    "locationId",
    "primaryPort",
    "allocatedMemoryMb",
    "allocatedCpuCores",
    "allocatedDiskMb"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_server",
  "title": "Update Server",
  "category": "Servers",
  "description": "Update server name, resources, environment, or startup command (PUT /api/servers/:id).",
  "method": "PUT",
  "path": "/servers/:serverId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 100,
     "pattern": "^[a-zA-Z0-9\\-_ .()&']+$",
     "description": "Server name: 1-100 letters, numbers, spaces, hyphens, underscores, dots, parentheses, ampersands, apostrophes"
    },
    "description": {
     "type": "string",
     "maxLength": 500
    },
    "allocatedMemoryMb": {
     "description": "Memory allocation in MB (512-131072)",
     "type": "integer",
     "minimum": 512,
     "maximum": 131072
    },
    "allocatedCpuCores": {
     "description": "CPU allocation in whole cores (1-128)",
     "type": "integer",
     "minimum": 1,
     "maximum": 128
    },
    "cpuAffinity": {
     "description": "CPU pin mask in cpuset form (e.g. \"0-3,6\"); null unpins, omit to leave unchanged",
     "anyOf": [
      {
       "type": "string",
       "maxLength": 512
      },
      {
       "type": "null"
      }
     ]
    },
    "allocatedDiskMb": {
     "description": "Disk allocation in MB (1024-1048576)",
     "type": "integer",
     "minimum": 1024,
     "maximum": 1048576
    },
    "environment": {
     "description": "Template variable overrides (values coerced to strings, max 4096 chars)",
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {
      "anyOf": [
       {
        "type": "string",
        "maxLength": 4096
       },
       {
        "type": "number"
       },
       {
        "type": "boolean"
       },
       {
        "type": "null"
       }
      ],
      "x-catalyst-coerce-string": true,
      "x-catalyst-max-length": 4096
     }
    },
    "startupCommand": {
     "anyOf": [
      {
       "type": "string",
       "maxLength": 4096
      },
      {
       "type": "null"
      }
     ]
    },
    "portBindings": {
     "type": "object",
     "description": "Container port → host port map"
    },
    "primaryPort": {
     "type": "integer",
     "description": "Primary port (1-65535)",
     "minimum": 1,
     "maximum": 65535
    },
    "primaryIp": {
     "type": "string",
     "description": "Static IP (macvlan mode only)"
    },
    "allocationId": {
     "type": "string",
     "description": "Node allocation to claim"
    },
    "networkMode": {
     "type": "string",
     "enum": [
      "bridge",
      "macvlan",
      "host"
     ],
     "description": "Network mode"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_server",
  "title": "Delete Server",
  "category": "Servers",
  "description": "Delete a stopped server (DELETE /api/servers/:id).",
  "method": "DELETE",
  "path": "/servers/:serverId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Server",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "clone_server_preflight",
  "title": "Clone Server Preflight",
  "category": "Servers",
  "description": "Resolve a server clone and return the node-specific change set, blockers and warnings WITHOUT creating anything (POST /api/servers/:id/clone/preflight). Cross-node clones must run this first and pass the returned preflightId to clone_server.",
  "method": "POST",
  "path": "/servers/:serverId/clone/preflight",
  "body": [
   "mode",
   "targetNodeId",
   "networkMode",
   "allocationId",
   "ownerId",
   "allocatedMemoryMb",
   "allocatedCpuCores",
   "cpuAffinity",
   "allocatedDiskMb"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "mode": {
     "type": "string",
     "enum": [
      "full",
      "configuration"
     ],
     "description": "full (config + files, source must be stopped) or configuration (config only + fresh install)"
    },
    "targetNodeId": {
     "type": "string",
     "description": "Node the clone will be created on"
    },
    "networkMode": {
     "description": "Network mode override",
     "type": "string",
     "enum": [
      "bridge",
      "macvlan",
      "host",
      "mc-lan-static",
      "mc-lan-dynamic"
     ]
    },
    "allocationId": {
     "description": "Node allocation to claim (host/bridge)",
     "type": "string"
    },
    "ownerId": {
     "description": "Owner for the clone",
     "type": "string"
    },
    "allocatedMemoryMb": {
     "description": "Memory override (MB)",
     "type": "integer",
     "minimum": 512,
     "maximum": 131072
    },
    "allocatedCpuCores": {
     "description": "CPU override (cores)",
     "type": "integer",
     "minimum": 1,
     "maximum": 128
    },
    "cpuAffinity": {
     "description": "CPU pin mask override in cpuset form (e.g. \"0-3,6\")",
     "anyOf": [
      {
       "type": "string",
       "maxLength": 512
      },
      {
       "type": "null"
      }
     ]
    },
    "allocatedDiskMb": {
     "description": "Disk override (MB)",
     "type": "integer",
     "minimum": 1024,
     "maximum": 1048576
    }
   },
   "required": [
    "serverId",
    "mode",
    "targetNodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Clone Server Preflight",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "clone_server",
  "title": "Clone Server",
  "category": "Servers",
  "description": "Clone a server (POST /api/servers/:id/clone). mode=full copies configuration and files (source must be stopped); mode=configuration copies configuration only and runs a fresh install. Cloning to a different node requires preflightId from clone_server_preflight and acknowledgedWarnings for any warnings it returned.",
  "method": "POST",
  "path": "/servers/:serverId/clone",
  "body": [
   "name",
   "nodeId",
   "mode",
   "copyFiles",
   "preflightId",
   "fingerprint",
   "acknowledgedWarnings",
   "allocationId",
   "networkMode",
   "allocatedMemoryMb",
   "allocatedCpuCores",
   "cpuAffinity",
   "allocatedDiskMb"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 100,
     "pattern": "^[a-zA-Z0-9\\-_ .()&']+$",
     "description": "Name for the cloned server"
    },
    "nodeId": {
     "description": "Target node (defaults to source node)",
     "type": "string"
    },
    "mode": {
     "description": "full or configuration",
     "type": "string",
     "enum": [
      "full",
      "configuration"
     ]
    },
    "copyFiles": {
     "description": "Deprecated alias: true → mode=full, false → mode=configuration",
     "type": "boolean"
    },
    "preflightId": {
     "description": "preflightId returned by clone_server_preflight (required cross-node)",
     "type": "string"
    },
    "fingerprint": {
     "description": "Fingerprint returned by clone_server_preflight",
     "type": "string"
    },
    "acknowledgedWarnings": {
     "description": "Warning codes to acknowledge",
     "type": "array",
     "items": {
      "type": "string"
     }
    },
    "allocationId": {
     "description": "Node allocation to claim",
     "type": "string"
    },
    "networkMode": {
     "description": "Network mode override",
     "type": "string",
     "enum": [
      "bridge",
      "macvlan",
      "host",
      "mc-lan-static",
      "mc-lan-dynamic"
     ]
    },
    "allocatedMemoryMb": {
     "description": "Memory override (MB)",
     "type": "integer",
     "minimum": 512,
     "maximum": 131072
    },
    "allocatedCpuCores": {
     "description": "CPU override (cores)",
     "type": "integer",
     "minimum": 1,
     "maximum": 128
    },
    "cpuAffinity": {
     "description": "CPU pin mask override in cpuset form (e.g. \"0-3,6\")",
     "anyOf": [
      {
       "type": "string",
       "maxLength": 512
      },
      {
       "type": "null"
      }
     ]
    },
    "allocatedDiskMb": {
     "description": "Disk override (MB)",
     "type": "integer",
     "minimum": 1024,
     "maximum": 1048576
    }
   },
   "required": [
    "serverId",
    "name"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Clone Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "resize_server_disk",
  "title": "Resize Server Disk",
  "category": "Servers",
  "description": "Resize server disk. Growing works online; shrinking needs the server stopped (POST /api/servers/:id/storage/resize).",
  "method": "POST",
  "path": "/servers/:serverId/storage/resize",
  "body": [
   "allocatedDiskMb"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "allocatedDiskMb": {
     "type": "integer",
     "minimum": 1024,
     "maximum": 9007199254740991,
     "description": "New disk size in MB"
    }
   },
   "required": [
    "serverId",
    "allocatedDiskMb"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Resize Server Disk",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "start_server",
  "title": "Start Server",
  "category": "Servers",
  "description": "Start a server (POST /api/servers/:id/start).",
  "method": "POST",
  "path": "/servers/:serverId/start",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Start Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "stop_server",
  "title": "Stop Server",
  "category": "Servers",
  "description": "Stop a server gracefully (POST /api/servers/:id/stop).",
  "method": "POST",
  "path": "/servers/:serverId/stop",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Stop Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "restart_server",
  "title": "Restart Server",
  "category": "Servers",
  "description": "Restart a server (POST /api/servers/:id/restart).",
  "method": "POST",
  "path": "/servers/:serverId/restart",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Restart Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "kill_server",
  "title": "Kill Server",
  "category": "Servers",
  "description": "Force-kill a server process (POST /api/servers/:id/kill).",
  "method": "POST",
  "path": "/servers/:serverId/kill",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Kill Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "install_server",
  "title": "Install Server",
  "category": "Servers",
  "description": "Run the first-time installer (POST /api/servers/:id/install).",
  "method": "POST",
  "path": "/servers/:serverId/install",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Install Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "reinstall_server",
  "title": "Reinstall Server",
  "category": "Servers",
  "description": "Delete all server files and reinstall from scratch. Irreversible (POST /api/servers/:id/reinstall).",
  "method": "POST",
  "path": "/servers/:serverId/reinstall",
  "body": "rest",
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Reinstall Server",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "cancel_install",
  "title": "Cancel Install",
  "category": "Servers",
  "description": "Cancel a stuck installer and reset to stopped (POST /api/servers/:id/cancel-install).",
  "method": "POST",
  "path": "/servers/:serverId/cancel-install",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Cancel Install",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "rebuild_server",
  "title": "Rebuild Server",
  "category": "Servers",
  "description": "Re-run the template install command while preserving server files (POST /api/servers/:id/rebuild).",
  "method": "POST",
  "path": "/servers/:serverId/rebuild",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Rebuild Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "suspend_server",
  "title": "Suspend Server",
  "category": "Servers",
  "description": "Suspend a server with an optional reason (POST /api/servers/:id/suspend).",
  "method": "POST",
  "path": "/servers/:serverId/suspend",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "reason": {
     "type": "string"
    },
    "stopServer": {
     "type": "boolean"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Suspend Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "unsuspend_server",
  "title": "Unsuspend Server",
  "category": "Servers",
  "description": "Lift a suspension (POST /api/servers/:id/unsuspend).",
  "method": "POST",
  "path": "/servers/:serverId/unsuspend",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Unsuspend Server",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "respond_to_eula",
  "title": "Respond To EULA",
  "category": "Servers",
  "description": "Accept or decline a Minecraft-style EULA prompt (POST /api/servers/eula).",
  "method": "POST",
  "path": "/servers/eula",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server waiting on the EULA prompt"
    },
    "accepted": {
     "type": "boolean",
     "description": "True to accept, false to decline"
    }
   },
   "required": [
    "serverId",
    "accepted"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Respond To EULA",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "send_console_command",
  "title": "Send Console Command",
  "category": "Servers",
  "description": "Send a console command to a running server (POST /api/servers/:id/console/command).",
  "method": "POST",
  "path": "/servers/:serverId/console/command",
  "body": [
   "command"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "command": {
     "type": "string",
     "minLength": 1,
     "description": "Command to execute, without leading slash"
    }
   },
   "required": [
    "serverId",
    "command"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Send Console Command",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "get_server_logs",
  "title": "Get Server Logs",
  "category": "Servers",
  "description": "Recent stored console output for a server (GET /api/servers/:id/logs).",
  "method": "GET",
  "path": "/servers/:serverId/logs",
  "queryKeys": [
   "lines"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "lines": {
     "description": "Number of lines, default 100",
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Server Logs",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_server_variables",
  "title": "Get Server Variables",
  "category": "Servers",
  "description": "Template variables and current values for a server (GET /api/servers/:id/variables).",
  "method": "GET",
  "path": "/servers/:serverId/variables",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Server Variables",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "update_server_variables",
  "title": "Update Server Variables",
  "category": "Servers",
  "description": "Update startup/environment variables for a server (PATCH /api/servers/:id/variables). The body is a flat variable-name → value map.",
  "method": "PATCH",
  "path": "/servers/:serverId/variables",
  "body": "variables",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "variables": {
     "description": "Flat map of variable name → new value",
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {
      "anyOf": [
       {
        "type": "string",
        "maxLength": 4096
       },
       {
        "type": "number"
       },
       {
        "type": "boolean"
       },
       {
        "type": "null"
       }
      ],
      "x-catalyst-coerce-string": true,
      "x-catalyst-max-length": 4096
     }
    }
   },
   "required": [
    "serverId",
    "variables"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Server Variables",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_files",
  "title": "List Files",
  "category": "Files",
  "description": "List files in a server directory (GET /api/servers/:id/files?path=...).",
  "method": "GET",
  "path": "/servers/:serverId/files",
  "queryKeys": [
   "path"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "path": {
     "description": "Directory path, defaults to /",
     "type": "string"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Files",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "download_file",
  "title": "Download File",
  "category": "Files",
  "description": "Download a text file's contents (GET /api/servers/:id/files/download). Binary files are truncated.",
  "method": "GET",
  "path": "/servers/:serverId/files/download",
  "queryKeys": [
   "path"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "path": {
     "type": "string",
     "description": "File path, e.g. /server.properties"
    }
   },
   "required": [
    "serverId",
    "path"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Download File",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "write_file",
  "title": "Write File",
  "category": "Files",
  "description": "Create or overwrite a text file with full content (POST /api/servers/:id/files/write).",
  "method": "POST",
  "path": "/servers/:serverId/files/write",
  "body": [
   "path",
   "content"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "path": {
     "type": "string",
     "description": "Destination file path"
    },
    "content": {
     "type": "string",
     "description": "Full file content"
    }
   },
   "required": [
    "serverId",
    "path",
    "content"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Write File",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "create_file_or_directory",
  "title": "Create File Or Directory",
  "category": "Files",
  "description": "Create an empty file or directory (POST /api/servers/:id/files/create).",
  "method": "POST",
  "path": "/servers/:serverId/files/create",
  "body": [
   "path",
   "isDirectory",
   "content"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "path": {
     "type": "string",
     "description": "Full file or directory path"
    },
    "isDirectory": {
     "type": "boolean",
     "description": "True to create a directory, false for a file"
    },
    "content": {
     "type": "string",
     "description": "Initial content for files"
    }
   },
   "required": [
    "serverId",
    "path",
    "isDirectory"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create File Or Directory",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "rename_file",
  "title": "Rename File",
  "category": "Files",
  "description": "Rename or move a file or directory (POST /api/servers/:id/files/rename).",
  "method": "POST",
  "path": "/servers/:serverId/files/rename",
  "body": [
   "from",
   "to"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "from": {
     "type": "string"
    },
    "to": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "from",
    "to"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Rename File",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_file",
  "title": "Delete File",
  "category": "Files",
  "description": "Delete a file or directory (DELETE /api/servers/:id/files/delete).",
  "method": "DELETE",
  "path": "/servers/:serverId/files/delete",
  "queryKeys": [
   "path"
  ],
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "path": {
     "type": "string",
     "description": "Path to delete"
    }
   },
   "required": [
    "serverId",
    "path"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete File",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "set_file_permissions",
  "title": "Set File Permissions",
  "category": "Files",
  "description": "chmod a file using octal notation like 644 (POST /api/servers/:id/files/permissions).",
  "method": "POST",
  "path": "/servers/:serverId/files/permissions",
  "body": [
   "path",
   "mode"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "path": {
     "type": "string"
    },
    "mode": {
     "type": "string",
     "pattern": "^[0-7]{3,4}$"
    }
   },
   "required": [
    "serverId",
    "path",
    "mode"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Set File Permissions",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "compress_files",
  "title": "Compress Files",
  "category": "Files",
  "description": "Compress files into a zip/tar.gz archive (POST /api/servers/:id/files/compress).",
  "method": "POST",
  "path": "/servers/:serverId/files/compress",
  "body": [
   "paths",
   "archiveName"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "paths": {
     "type": "array",
     "items": {
      "type": "string"
     },
     "minItems": 1,
     "description": "Source paths to include"
    },
    "archiveName": {
     "type": "string",
     "description": "Archive path, e.g. /backup.zip"
    }
   },
   "required": [
    "serverId",
    "paths",
    "archiveName"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Compress Files",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "decompress_archive",
  "title": "Decompress Archive",
  "category": "Files",
  "description": "Extract a zip/tar.gz archive (POST /api/servers/:id/files/decompress).",
  "method": "POST",
  "path": "/servers/:serverId/files/decompress",
  "body": [
   "archivePath",
   "targetPath"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "archivePath": {
     "type": "string",
     "description": "Archive path"
    },
    "targetPath": {
     "type": "string",
     "description": "Target directory to extract into (required)"
    }
   },
   "required": [
    "serverId",
    "archivePath",
    "targetPath"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Decompress Archive",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_archive_contents",
  "title": "List Archive Contents",
  "category": "Files",
  "description": "Peek inside an archive without extracting it (POST /api/servers/:id/files/archive-contents).",
  "method": "POST",
  "path": "/servers/:serverId/files/archive-contents",
  "body": [
   "archivePath"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "archivePath": {
     "type": "string",
     "description": "Archive path"
    }
   },
   "required": [
    "serverId",
    "archivePath"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Archive Contents",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_server_allocations",
  "title": "List Server Allocations",
  "category": "Network",
  "description": "Network allocations bound to a server (GET /api/servers/:id/allocations).",
  "method": "GET",
  "path": "/servers/:serverId/allocations",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Server Allocations",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "add_server_allocation",
  "title": "Add Server Allocation",
  "category": "Network",
  "description": "Bind a free node allocation or a host/container port pair to a server (POST /api/servers/:id/allocations). Provide allocationId, or both containerPort and hostPort.",
  "method": "POST",
  "path": "/servers/:serverId/allocations",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "allocationId": {
     "type": "string"
    },
    "containerPort": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535
    },
    "hostPort": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Add Server Allocation",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "remove_server_allocation",
  "title": "Remove Server Allocation",
  "category": "Network",
  "description": "Unbind a network allocation from a server by its container port (DELETE /api/servers/:id/allocations/:containerPort).",
  "method": "DELETE",
  "path": "/servers/:serverId/allocations/:containerPort",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "containerPort": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535,
     "description": "Container port of the binding to remove (see list_server_allocations)"
    }
   },
   "required": [
    "serverId",
    "containerPort"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Remove Server Allocation",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_database_hosts",
  "title": "List Database Hosts",
  "category": "Databases",
  "description": "Database hosts available for provisioning (GET /api/servers/database-hosts).",
  "method": "GET",
  "path": "/servers/database-hosts",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Database Hosts",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_server_databases",
  "title": "List Server Databases",
  "category": "Databases",
  "description": "Databases owned by a server (GET /api/servers/:id/databases).",
  "method": "GET",
  "path": "/servers/:serverId/databases",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Server Databases",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_server_database",
  "title": "Create Server Database",
  "category": "Databases",
  "description": "Provision a database for a server (POST /api/servers/:id/databases).",
  "method": "POST",
  "path": "/servers/:serverId/databases",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "hostId": {
     "type": "string",
     "description": "Database host ID from list_database_hosts"
    },
    "name": {
     "description": "Desired database name; normalized to lowercase letters/numbers/underscores (max 32). Generated when omitted",
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "hostId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Server Database",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_server_database",
  "title": "Delete Server Database",
  "category": "Databases",
  "description": "Delete a server database (DELETE /api/servers/:id/databases/:databaseId).",
  "method": "DELETE",
  "path": "/servers/:serverId/databases/:databaseId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "databaseId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "databaseId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Server Database",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_backups",
  "title": "List Backups",
  "category": "Backups",
  "description": "Backups for a server, newest first (GET /api/servers/:id/backups).",
  "method": "GET",
  "path": "/servers/:serverId/backups",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Backups",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_backup",
  "title": "Create Backup",
  "category": "Backups",
  "description": "Start a backup of a server (POST /api/servers/:id/backups).",
  "method": "POST",
  "path": "/servers/:serverId/backups",
  "body": [
   "name",
   "compressed",
   "pinned",
   "secondaryDrive"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "name": {
     "description": "Friendly backup name",
     "type": "string"
    },
    "secondaryDrive": {
     "description": "Also copy the finished archive to the admin-configured secondary drive. Fails with BACKUP_SECONDARY_UNAVAILABLE when no drive is enabled or the server uses S3/SFTP storage",
     "type": "boolean"
    },
    "compressed": {
     "type": "boolean",
     "description": "Store as a plain uncompressed .tar when false"
    },
    "pinned": {
     "type": "boolean",
     "description": "Pin the backup so retention never prunes it"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Backup",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "restore_backup",
  "title": "Restore Backup",
  "category": "Backups",
  "description": "Restore a backup over the server's current files (POST /api/servers/:id/backups/:backupId/restore).",
  "method": "POST",
  "path": "/servers/:serverId/backups/:backupId/restore",
  "body": [],
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "backupId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "backupId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Restore Backup",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_backup",
  "title": "Delete Backup",
  "category": "Backups",
  "description": "Delete a backup (DELETE /api/servers/:id/backups/:backupId).",
  "method": "DELETE",
  "path": "/servers/:serverId/backups/:backupId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "backupId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "backupId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Backup",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_scheduled_tasks",
  "title": "List Scheduled Tasks",
  "category": "Schedules",
  "description": "Cron tasks for a server (GET /api/servers/:id/tasks).",
  "method": "GET",
  "path": "/servers/:serverId/tasks",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Scheduled Tasks",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_scheduled_task",
  "title": "Create Scheduled Task",
  "category": "Schedules",
  "description": "Create a cron task: restart/stop/start/backup/command (POST /api/servers/:id/tasks). Backup tasks accept payload {stopBeforeBackup, startAfterBackup} to gracefully stop first and start again once the backup finishes, plus {compressed: false} for a plain uncompressed .tar. Tasks always start enabled.",
  "method": "POST",
  "path": "/servers/:serverId/tasks",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "name": {
     "type": "string"
    },
    "action": {
     "type": "string",
     "enum": [
      "restart",
      "stop",
      "start",
      "backup",
      "command"
     ]
    },
    "schedule": {
     "type": "string",
     "description": "Cron expression, e.g. 0 3 * * *"
    },
    "payload": {
     "description": "Extra data, e.g. {command: 'say hi'}",
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {}
    },
    "description": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "name",
    "action",
    "schedule"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Scheduled Task",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_scheduled_task",
  "title": "Update Scheduled Task",
  "category": "Schedules",
  "description": "Update a scheduled task (PUT /api/servers/:id/tasks/:taskId).",
  "method": "PUT",
  "path": "/servers/:serverId/tasks/:taskId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "taskId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "action": {
     "type": "string",
     "enum": [
      "restart",
      "stop",
      "start",
      "backup",
      "command"
     ]
    },
    "schedule": {
     "type": "string"
    },
    "enabled": {
     "type": "boolean"
    },
    "payload": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {}
    }
   },
   "required": [
    "serverId",
    "taskId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Scheduled Task",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_scheduled_task",
  "title": "Delete Scheduled Task",
  "category": "Schedules",
  "description": "Delete a scheduled task (DELETE /api/servers/:id/tasks/:taskId).",
  "method": "DELETE",
  "path": "/servers/:serverId/tasks/:taskId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "taskId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "taskId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Scheduled Task",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_scheduled_task",
  "title": "Get Scheduled Task",
  "category": "Schedules",
  "description": "One scheduled task with its run state (GET /api/servers/:id/tasks/:taskId).",
  "method": "GET",
  "path": "/servers/:serverId/tasks/:taskId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "taskId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "taskId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Scheduled Task",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "execute_scheduled_task",
  "title": "Execute Scheduled Task",
  "category": "Schedules",
  "description": "Run a scheduled task immediately (POST /api/servers/:id/tasks/:taskId/execute).",
  "method": "POST",
  "path": "/servers/:serverId/tasks/:taskId/execute",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "taskId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "taskId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Execute Scheduled Task",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_nodes",
  "title": "List Nodes",
  "category": "Nodes",
  "description": "List compute nodes with online status (GET /api/nodes). Returns all nodes visible to the key; the endpoint has no pagination or search.",
  "method": "GET",
  "path": "/nodes",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Nodes",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_node",
  "title": "Get Node",
  "category": "Nodes",
  "description": "Full details for one node (GET /api/nodes/:id).",
  "method": "GET",
  "path": "/nodes/:nodeId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Node",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_node",
  "title": "Create Node",
  "category": "Nodes",
  "description": "Register a new compute node (POST /api/nodes). The response includes the agent secret.",
  "method": "POST",
  "path": "/nodes",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "hostname": {
     "type": "string",
     "description": "Agent-visible hostname or IP"
    },
    "publicAddress": {
     "type": "string",
     "description": "Public address players connect to"
    },
    "locationId": {
     "type": "string"
    },
    "maxMemoryMb": {
     "type": "integer",
     "minimum": 128,
     "maximum": 9007199254740991
    },
    "maxCpuCores": {
     "type": "number",
     "minimum": 1
    },
    "description": {
     "type": "string"
    },
    "sftpPort": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535
    }
   },
   "required": [
    "name",
    "hostname",
    "publicAddress",
    "locationId",
    "maxMemoryMb",
    "maxCpuCores"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Node",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_node",
  "title": "Update Node",
  "category": "Nodes",
  "description": "Update node capacity, addresses, or metadata (PUT /api/nodes/:id).",
  "method": "PUT",
  "path": "/nodes/:nodeId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "hostname": {
     "type": "string"
    },
    "publicAddress": {
     "type": "string"
    },
    "maxMemoryMb": {
     "type": "integer",
     "minimum": 128,
     "maximum": 9007199254740991
    },
    "maxCpuCores": {
     "type": "number",
     "minimum": 1
    },
    "description": {
     "type": "string"
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Node",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_node",
  "title": "Delete Node",
  "category": "Nodes",
  "description": "Delete an empty node (DELETE /api/nodes/:id). Move or delete its servers first.",
  "method": "DELETE",
  "path": "/nodes/:nodeId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Node",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_node_allocations",
  "title": "List Node Allocations",
  "category": "Nodes",
  "description": "IP/port allocations on a node (GET /api/nodes/:id/allocations).",
  "method": "GET",
  "path": "/nodes/:nodeId/allocations",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Node Allocations",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_node_allocation",
  "title": "Create Node Allocation",
  "category": "Nodes",
  "description": "Add an IP/port allocation pool entry to a node (POST /api/nodes/:id/allocations).",
  "method": "POST",
  "path": "/nodes/:nodeId/allocations",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    },
    "ip": {
     "type": "string",
     "description": "Bind IP, e.g. 0.0.0.0"
    },
    "ports": {
     "type": "string",
     "description": "Ports or ranges, e.g. 25565-25570, 19132"
    },
    "alias": {
     "type": "string"
    }
   },
   "required": [
    "nodeId",
    "ip",
    "ports"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Node Allocation",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_node_allocation",
  "title": "Delete Node Allocation",
  "category": "Nodes",
  "description": "Delete a free node allocation (DELETE /api/nodes/:id/allocations/:allocationId).",
  "method": "DELETE",
  "path": "/nodes/:nodeId/allocations/:allocationId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    },
    "allocationId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId",
    "allocationId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Node Allocation",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_node_stats",
  "title": "Get Node Stats",
  "category": "Nodes",
  "description": "Resource usage and capacity for a node (GET /api/nodes/:id/stats).",
  "method": "GET",
  "path": "/nodes/:nodeId/stats",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Node Stats",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_node_metrics_history",
  "title": "Get Node Metrics History",
  "category": "Nodes",
  "description": "Time-series CPU/memory/disk history for a node (GET /api/nodes/:id/metrics).",
  "method": "GET",
  "path": "/nodes/:nodeId/metrics",
  "queryKeys": [
   "hours",
   "limit"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    },
    "hours": {
     "type": "integer",
     "minimum": 1,
     "maximum": 168
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 1000
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Node Metrics History",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_node_assignments",
  "title": "List Node Assignments",
  "category": "Nodes",
  "description": "User/role assignments on a node (GET /api/nodes/:id/assignments).",
  "method": "GET",
  "path": "/nodes/:nodeId/assignments",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Node Assignments",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "assign_node",
  "title": "Assign Node",
  "category": "Nodes",
  "description": "Assign a node to a user or role, optionally expiring (POST /api/nodes/:id/assign).",
  "method": "POST",
  "path": "/nodes/:nodeId/assign",
  "body": [
   "targetType",
   "targetId",
   "expiresAt"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    },
    "targetType": {
     "type": "string",
     "enum": [
      "user",
      "role"
     ],
     "description": "Kind of principal to assign (user or role)"
    },
    "targetId": {
     "type": "string",
     "description": "User or role ID to assign"
    },
    "expiresAt": {
     "type": "string",
     "description": "ISO timestamp for temporary access"
    }
   },
   "required": [
    "nodeId",
    "targetType",
    "targetId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Assign Node",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "remove_node_assignment",
  "title": "Remove Node Assignment",
  "category": "Nodes",
  "description": "Remove a node assignment (DELETE /api/nodes/:id/assignments/:assignmentId).",
  "method": "DELETE",
  "path": "/nodes/:nodeId/assignments/:assignmentId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nodeId": {
     "type": "string"
    },
    "assignmentId": {
     "type": "string"
    }
   },
   "required": [
    "nodeId",
    "assignmentId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Remove Node Assignment",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_locations",
  "title": "List Locations",
  "category": "Locations",
  "description": "List datacenter locations with node counts (GET /api/locations).",
  "method": "GET",
  "path": "/locations",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Locations",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_location",
  "title": "Get Location",
  "category": "Locations",
  "description": "One location with its nodes (GET /api/locations/:id).",
  "method": "GET",
  "path": "/locations/:locationId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "locationId": {
     "type": "string"
    }
   },
   "required": [
    "locationId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Location",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_location",
  "title": "Create Location",
  "category": "Locations",
  "description": "Create a location (POST /api/locations).",
  "method": "POST",
  "path": "/locations",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    }
   },
   "required": [
    "name"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Location",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_location",
  "title": "Update Location",
  "category": "Locations",
  "description": "Update a location (PUT /api/locations/:id).",
  "method": "PUT",
  "path": "/locations/:locationId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "locationId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    }
   },
   "required": [
    "locationId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Location",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_location",
  "title": "Delete Location",
  "category": "Locations",
  "description": "Delete an empty location (DELETE /api/locations/:id).",
  "method": "DELETE",
  "path": "/locations/:locationId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "locationId": {
     "type": "string"
    }
   },
   "required": [
    "locationId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Location",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_templates",
  "title": "List Templates",
  "category": "Templates",
  "description": "List server templates/eggs (GET /api/templates). Supports offset pagination and nest filtering.",
  "method": "GET",
  "path": "/templates",
  "queryKeys": [
   "nestId",
   "limit",
   "offset",
   "full"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "offset": {
     "description": "Templates to skip, for pagination",
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "limit": {
     "description": "Page size, 1-100 (omitted returns all)",
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "nestId": {
     "description": "Filter by nest/category",
     "type": "string"
    },
    "full": {
     "description": "Include install scripts",
     "type": "boolean"
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Templates",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_template",
  "title": "Get Template",
  "category": "Templates",
  "description": "Full template including variables and install script (GET /api/templates/:id).",
  "method": "GET",
  "path": "/templates/:templateId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "templateId": {
     "type": "string"
    }
   },
   "required": [
    "templateId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Template",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_template",
  "title": "Create Template",
  "category": "Templates",
  "description": "Create a server template/egg (POST /api/templates). Needs author, image, startup, and variables.",
  "method": "POST",
  "path": "/templates",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "author": {
     "type": "string"
    },
    "version": {
     "type": "string",
     "description": "Template version label, e.g. 1.0.0"
    },
    "description": {
     "type": "string"
    },
    "image": {
     "type": "string",
     "description": "Default container image, e.g. ghcr.io/pterodactyl/yolks:java_21"
    },
    "startup": {
     "type": "string",
     "description": "Startup command, e.g. java -jar server.jar"
    },
    "stopCommand": {
     "type": "string",
     "description": "Graceful stop command, e.g. stop"
    },
    "variables": {
     "description": "Environment variable definitions",
     "type": "array",
     "items": {
      "type": "object",
      "propertyNames": {
       "type": "string"
      },
      "additionalProperties": {}
     }
    },
    "installScript": {
     "type": "string"
    },
    "supportedPorts": {
     "type": "array",
     "items": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
     },
     "description": "Ports players connect on, e.g. [25565]"
    },
    "allocatedMemoryMb": {
     "type": "integer",
     "minimum": 512,
     "maximum": 131072,
     "description": "Default memory allocation in MB"
    },
    "allocatedCpuCores": {
     "type": "integer",
     "minimum": 1,
     "maximum": 128,
     "description": "Default CPU allocation in whole cores"
    },
    "nestId": {
     "type": "string"
    },
    "allocatedDiskMb": {
     "type": "integer",
     "minimum": 1024,
     "maximum": 1048576,
     "description": "Default disk allocation in MB"
    }
   },
   "required": [
    "name",
    "author",
    "version",
    "image",
    "startup",
    "stopCommand",
    "supportedPorts",
    "allocatedMemoryMb",
    "allocatedCpuCores"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Template",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_template",
  "title": "Update Template",
  "category": "Templates",
  "description": "Update a template (PUT /api/templates/:id). Only the given fields change.",
  "method": "PUT",
  "path": "/templates/:templateId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "templateId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "author": {
     "type": "string"
    },
    "version": {
     "type": "string"
    },
    "image": {
     "type": "string"
    },
    "startup": {
     "type": "string"
    },
    "stopCommand": {
     "type": "string"
    },
    "variables": {
     "type": "array",
     "items": {
      "type": "object",
      "propertyNames": {
       "type": "string"
      },
      "additionalProperties": {}
     }
    },
    "installScript": {
     "type": "string"
    },
    "nestId": {
     "type": [
      "string",
      "null"
     ]
    },
    "supportedPorts": {
     "type": "array",
     "items": {
      "type": "integer"
     },
     "description": "Port ranges players connect on, e.g. [25565]"
    },
    "allocatedMemoryMb": {
     "type": "integer",
     "description": "Default memory allocation in MB (512-131072)",
     "minimum": 512,
     "maximum": 131072
    },
    "allocatedCpuCores": {
     "type": "integer",
     "description": "Default CPU allocation in whole cores (1-128)",
     "minimum": 1,
     "maximum": 128
    },
    "allocatedDiskMb": {
     "type": "integer",
     "description": "Default disk allocation in MB (1024-1048576)",
     "minimum": 1024,
     "maximum": 1048576
    }
   },
   "required": [
    "templateId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Template",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_template",
  "title": "Delete Template",
  "category": "Templates",
  "description": "Delete a template that no server uses (DELETE /api/templates/:id).",
  "method": "DELETE",
  "path": "/templates/:templateId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "templateId": {
     "type": "string"
    }
   },
   "required": [
    "templateId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Template",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "import_pterodactyl_egg",
  "title": "Import Pterodactyl Egg",
  "category": "Templates",
  "description": "Convert a Pterodactyl egg JSON into a Catalyst template (POST /api/templates/import-pterodactyl).",
  "method": "POST",
  "path": "/templates/import-pterodactyl",
  "body": "egg",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "egg": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {},
     "description": "Full Pterodactyl egg JSON object"
    },
    "nestId": {
     "type": "string"
    }
   },
   "required": [
    "egg"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Import Pterodactyl Egg",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_nests",
  "title": "List Nests",
  "category": "Templates",
  "description": "Template categories/nests (GET /api/nests).",
  "method": "GET",
  "path": "/nests",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Nests",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_nest",
  "title": "Get Nest",
  "category": "Templates",
  "description": "One template nest with its templates (GET /api/nests/:id).",
  "method": "GET",
  "path": "/nests/:nestId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nestId": {
     "type": "string"
    }
   },
   "required": [
    "nestId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Nest",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_nest",
  "title": "Create Nest",
  "category": "Templates",
  "description": "Create a template category/nest (POST /api/nests).",
  "method": "POST",
  "path": "/nests",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "icon": {
     "type": "string"
    },
    "author": {
     "type": "string"
    }
   },
   "required": [
    "name"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Nest",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_nest",
  "title": "Update Nest",
  "category": "Templates",
  "description": "Rename or re-describe a nest (PUT /api/nests/:id).",
  "method": "PUT",
  "path": "/nests/:nestId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nestId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "icon": {
     "type": "string"
    },
    "author": {
     "type": "string"
    }
   },
   "required": [
    "nestId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Nest",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_nest",
  "title": "Delete Nest",
  "category": "Templates",
  "description": "Delete a nest; its templates become uncategorized (DELETE /api/nests/:id).",
  "method": "DELETE",
  "path": "/nests/:nestId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "nestId": {
     "type": "string"
    }
   },
   "required": [
    "nestId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Nest",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_users",
  "title": "List Users",
  "category": "Users",
  "description": "List panel users with search and pagination (GET /api/admin/users).",
  "method": "GET",
  "path": "/admin/users",
  "queryKeys": [
   "search",
   "page",
   "limit"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "search": {
     "type": "string"
    },
    "page": {
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Users",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_user",
  "title": "Create User",
  "category": "Users",
  "description": "Create a user with email, username, and password (POST /api/admin/users).",
  "method": "POST",
  "path": "/admin/users",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "email": {
     "type": "string",
     "format": "email",
     "pattern": "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$"
    },
    "username": {
     "type": "string",
     "minLength": 2,
     "maxLength": 32
    },
    "password": {
     "type": "string",
     "minLength": 8,
     "description": "Minimum 8 characters"
    },
    "roleIds": {
     "type": "array",
     "items": {
      "type": "string"
     }
    }
   },
   "required": [
    "email",
    "username",
    "password"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create User",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_user",
  "title": "Update User",
  "category": "Users",
  "description": "Update email, username, role assignments, or password (PUT /api/admin/users/:id).",
  "method": "PUT",
  "path": "/admin/users/:userId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    },
    "email": {
     "type": "string",
     "format": "email",
     "pattern": "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$"
    },
    "username": {
     "type": "string",
     "minLength": 2,
     "maxLength": 32
    },
    "password": {
     "description": "New password (minimum 8 characters)",
     "type": "string",
     "minLength": 8
    },
    "roleIds": {
     "type": "array",
     "items": {
      "type": "string"
     }
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update User",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_user",
  "title": "Delete User",
  "category": "Users",
  "description": "Delete a user and revoke their access (DELETE /api/admin/users/:id/delete).",
  "method": "POST",
  "path": "/admin/users/:userId/delete",
  "body": [],
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete User",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "ban_user",
  "title": "Ban User",
  "category": "Users",
  "description": "Ban a user with an optional reason and expiry (POST /api/admin/users/:id/ban).",
  "method": "POST",
  "path": "/admin/users/:userId/ban",
  "body": "rest",
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    },
    "reason": {
     "type": "string"
    },
    "expiresInSeconds": {
     "description": "Ban duration in seconds; omit for a permanent ban",
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Ban User",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "unban_user",
  "title": "Unban User",
  "category": "Users",
  "description": "Lift a user ban (POST /api/admin/users/:id/unban).",
  "method": "POST",
  "path": "/admin/users/:userId/unban",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Unban User",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_user_servers",
  "title": "List User Servers",
  "category": "Users",
  "description": "Servers a user owns or can access (GET /api/admin/users/:id/servers).",
  "method": "GET",
  "path": "/admin/users/:userId/servers",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List User Servers",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_roles",
  "title": "List Roles",
  "category": "Roles and keys",
  "description": "List roles with permissions (GET /api/roles).",
  "method": "GET",
  "path": "/roles",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Roles",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_role",
  "title": "Get Role",
  "category": "Roles and keys",
  "description": "One role with members and grants (GET /api/roles/:id).",
  "method": "GET",
  "path": "/roles/:roleId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    }
   },
   "required": [
    "roleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Role",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_role",
  "title": "Create Role",
  "category": "Roles and keys",
  "description": "Create a role with a permission set (POST /api/roles).",
  "method": "POST",
  "path": "/roles",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "permissions": {
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string"
     },
     "description": "e.g. [server.read, server.start] or [*]"
    },
    "scope": {
     "description": "Scoped server/node grants (replace-all). See set_role_scope to change later.",
     "type": "object",
     "properties": {
      "mode": {
       "type": "string",
       "enum": [
        "none",
        "servers",
        "nodes"
       ]
      },
      "serverIds": {
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      "nodeIds": {
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      "permissions": {
       "type": "array",
       "items": {
        "type": "string"
       }
      }
     },
     "required": [
      "mode"
     ],
     "additionalProperties": false
    }
   },
   "required": [
    "name",
    "permissions"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Role",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_role",
  "title": "Update Role",
  "category": "Roles and keys",
  "description": "Rename a role or replace its permissions (PUT /api/roles/:id).",
  "method": "PUT",
  "path": "/roles/:roleId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "permissions": {
     "type": "array",
     "items": {
      "type": "string"
     }
    },
    "scope": {
     "description": "Replacement scoped grants; mode none clears them.",
     "type": "object",
     "properties": {
      "mode": {
       "type": "string",
       "enum": [
        "none",
        "servers",
        "nodes"
       ]
      },
      "serverIds": {
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      "nodeIds": {
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      "permissions": {
       "type": "array",
       "items": {
        "type": "string"
       }
      }
     },
     "required": [
      "mode"
     ],
     "additionalProperties": false
    }
   },
   "required": [
    "roleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Role",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_role",
  "title": "Delete Role",
  "category": "Roles and keys",
  "description": "Delete a role (DELETE /api/roles/:id). Members lose its permissions.",
  "method": "DELETE",
  "path": "/roles/:roleId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    }
   },
   "required": [
    "roleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Role",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "assign_role_to_user",
  "title": "Assign Role To User",
  "category": "Roles and keys",
  "description": "Add a user to a role (POST /api/roles/:roleId/users/:userId).",
  "method": "POST",
  "path": "/roles/:roleId/users/:userId",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    },
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "roleId",
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Assign Role To User",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "remove_role_from_user",
  "title": "Remove Role From User",
  "category": "Roles and keys",
  "description": "Remove a user from a role (DELETE /api/roles/:roleId/users/:userId).",
  "method": "DELETE",
  "path": "/roles/:roleId/users/:userId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    },
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "roleId",
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Remove Role From User",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_role_presets",
  "title": "List Role Presets",
  "category": "Roles and keys",
  "description": "Ready-made permission bundles for creating roles (GET /api/roles/presets).",
  "method": "GET",
  "path": "/roles/presets",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Role Presets",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_user_roles",
  "title": "Get User Roles",
  "category": "Roles and keys",
  "description": "Roles and aggregated permissions for one user (GET /api/roles/users/:userId/roles).",
  "method": "GET",
  "path": "/roles/users/:userId/roles",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get User Roles",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "add_role_permission",
  "title": "Add Role Permission",
  "category": "Roles and keys",
  "description": "Add a single permission to a role (POST /api/roles/:id/permissions). You cannot touch roles you belong to.",
  "method": "POST",
  "path": "/roles/:roleId/permissions",
  "body": [
   "permission"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    },
    "permission": {
     "type": "string"
    }
   },
   "required": [
    "roleId",
    "permission"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Add Role Permission",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "remove_role_permission",
  "title": "Remove Role Permission",
  "category": "Roles and keys",
  "description": "Remove a single permission from a role (DELETE /api/roles/:id/permissions/:permission).",
  "method": "DELETE",
  "path": "/roles/:roleId/permissions/:permission",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    },
    "permission": {
     "type": "string"
    }
   },
   "required": [
    "roleId",
    "permission"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Remove Role Permission",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "set_role_scope",
  "title": "Set Role Scope",
  "category": "Roles and keys",
  "description": "Replace a role's server/node scoped grants (PUT /api/roles/:id with scope). Mode none clears grants.",
  "method": "PUT",
  "path": "/roles/:roleId",
  "body": [
   "scope"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    },
    "scope": {
     "type": "object",
     "properties": {
      "mode": {
       "type": "string",
       "enum": [
        "none",
        "servers",
        "nodes"
       ],
       "description": "none clears all scoped grants"
      },
      "serverIds": {
       "description": "Required when mode is servers",
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      "nodeIds": {
       "description": "Required when mode is nodes; use * for all nodes",
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      "permissions": {
       "description": "Scoped permissions, e.g. [file.read, console.read]",
       "type": "array",
       "items": {
        "type": "string"
       }
      }
     },
     "required": [
      "mode"
     ],
     "additionalProperties": false,
     "description": "Role wizard scoped access (replace-all semantics)"
    }
   },
   "required": [
    "roleId",
    "scope"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Set Role Scope",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_role_nodes",
  "title": "List Role Nodes",
  "category": "Roles and keys",
  "description": "Nodes assigned to a role, including wildcard coverage (GET /api/roles/:id/nodes).",
  "method": "GET",
  "path": "/roles/:roleId/nodes",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "roleId": {
     "type": "string"
    }
   },
   "required": [
    "roleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Role Nodes",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_user_nodes",
  "title": "Get User Nodes",
  "category": "Roles and keys",
  "description": "Nodes a user can reach via assignments and roles (GET /api/roles/users/:userId/nodes).",
  "method": "GET",
  "path": "/roles/users/:userId/nodes",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "userId": {
     "type": "string"
    }
   },
   "required": [
    "userId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get User Nodes",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_api_keys",
  "title": "List API Keys",
  "category": "Roles and keys",
  "description": "List API keys (admin sees all; others see their own) (GET /api/admin/api-keys). Unpaginated.",
  "method": "GET",
  "path": "/admin/api-keys",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List API Keys",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_api_key",
  "title": "Create API Key",
  "category": "Roles and keys",
  "description": "Create an API key. The secret is returned once (POST /api/admin/api-keys).",
  "method": "POST",
  "path": "/admin/api-keys",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 100
    },
    "allPermissions": {
     "description": "Inherit the creator's full permission set",
     "type": "boolean"
    },
    "permissions": {
     "description": "Scoped permissions when allPermissions is false",
     "type": "array",
     "items": {
      "type": "string"
     }
    },
    "expiresIn": {
     "description": "Lifetime in seconds",
     "type": "integer",
     "minimum": 3600,
     "maximum": 31536000
    },
    "rateLimitMax": {
     "type": "integer",
     "description": "Max requests per time window (default 100)",
     "minimum": 1,
     "maximum": 10000
    },
    "rateLimitTimeWindow": {
     "type": "integer",
     "description": "Rate-limit window in ms (default 60000)",
     "minimum": 1000,
     "maximum": 3600000
    }
   },
   "required": [
    "name"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create API Key",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "get_api_key",
  "title": "Get API Key",
  "category": "Roles and keys",
  "description": "One API key's metadata (never the secret) (GET /api/admin/api-keys/:id).",
  "method": "GET",
  "path": "/admin/api-keys/:keyId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "keyId": {
     "type": "string"
    }
   },
   "required": [
    "keyId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get API Key",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "update_api_key",
  "title": "Update API Key",
  "category": "Roles and keys",
  "description": "Rename, enable/disable, or adjust rate limits (PATCH /api/admin/api-keys/:id).",
  "method": "PATCH",
  "path": "/admin/api-keys/:keyId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "keyId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "enabled": {
     "type": "boolean"
    },
    "rateLimitMax": {
     "type": "integer",
     "minimum": 1,
     "maximum": 10000
    }
   },
   "required": [
    "keyId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update API Key",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_api_key",
  "title": "Delete API Key",
  "category": "Roles and keys",
  "description": "Revoke an API key immediately (DELETE /api/admin/api-keys/:id).",
  "method": "DELETE",
  "path": "/admin/api-keys/:keyId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "keyId": {
     "type": "string"
    }
   },
   "required": [
    "keyId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete API Key",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_api_key_usage",
  "title": "Get API Key Usage",
  "category": "Roles and keys",
  "description": "Request counts and last-use timestamp for a key (GET /api/admin/api-keys/:id/usage).",
  "method": "GET",
  "path": "/admin/api-keys/:keyId/usage",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "keyId": {
     "type": "string"
    }
   },
   "required": [
    "keyId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get API Key Usage",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_alert_rules",
  "title": "List Alert Rules",
  "category": "Alerts",
  "description": "Alert rules for thresholds, offline nodes, and crashes (GET /api/alert-rules).",
  "method": "GET",
  "path": "/alert-rules",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Alert Rules",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_alert_rule",
  "title": "Create Alert Rule",
  "category": "Alerts",
  "description": "Create an alert rule (POST /api/alert-rules).",
  "method": "POST",
  "path": "/alert-rules",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "type": {
     "type": "string",
     "enum": [
      "resource_threshold",
      "node_offline",
      "server_crashed"
     ]
    },
    "target": {
     "type": "string",
     "enum": [
      "server",
      "node",
      "global"
     ]
    },
    "targetId": {
     "type": "string"
    },
    "conditions": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {},
     "description": "Thresholds, e.g. {cpuPercent: 90}"
    },
    "actions": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {},
     "description": "Webhooks/notifications, e.g. {webhooks: [...]}"
    },
    "description": {
     "type": "string"
    },
    "enabled": {
     "type": "boolean"
    }
   },
   "required": [
    "name",
    "type",
    "target",
    "conditions",
    "actions"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Alert Rule",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "get_alert_rule",
  "title": "Get Alert Rule",
  "category": "Alerts",
  "description": "One alert rule with conditions and actions (GET /api/alert-rules/:id).",
  "method": "GET",
  "path": "/alert-rules/:ruleId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "ruleId": {
     "type": "string"
    }
   },
   "required": [
    "ruleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Alert Rule",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "update_alert_rule",
  "title": "Update Alert Rule",
  "category": "Alerts",
  "description": "Update an alert rule's name, conditions, actions, or enabled flag (PUT /api/alert-rules/:id).",
  "method": "PUT",
  "path": "/alert-rules/:ruleId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "ruleId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "description": {
     "type": "string"
    },
    "conditions": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {}
    },
    "actions": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {}
    },
    "enabled": {
     "type": "boolean"
    }
   },
   "required": [
    "ruleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update Alert Rule",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_alert_rule",
  "title": "Delete Alert Rule",
  "category": "Alerts",
  "description": "Delete an alert rule (DELETE /api/alert-rules/:id).",
  "method": "DELETE",
  "path": "/alert-rules/:ruleId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "ruleId": {
     "type": "string"
    }
   },
   "required": [
    "ruleId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Alert Rule",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_alerts",
  "title": "List Alerts",
  "category": "Alerts",
  "description": "Fired alerts, newest first (GET /api/alerts).",
  "method": "GET",
  "path": "/alerts",
  "queryKeys": [
   "page",
   "limit",
   "serverId",
   "nodeId",
   "type",
   "severity",
   "resolved",
   "scope"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "page": {
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "serverId": {
     "description": "Filter by server",
     "type": "string"
    },
    "nodeId": {
     "description": "Filter by node",
     "type": "string"
    },
    "type": {
     "description": "Filter by alert type",
     "type": "string"
    },
    "severity": {
     "description": "Filter by severity",
     "type": "string"
    },
    "resolved": {
     "description": "Filter by resolved state",
     "type": "boolean"
    },
    "scope": {
     "type": "string",
     "enum": [
      "mine",
      "all"
     ]
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Alerts",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "resolve_alert",
  "title": "Resolve Alert",
  "category": "Alerts",
  "description": "Mark an alert resolved (POST /api/alerts/:id/resolve).",
  "method": "POST",
  "path": "/alerts/:alertId/resolve",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "alertId": {
     "type": "string"
    }
   },
   "required": [
    "alertId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Resolve Alert",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_alert_deliveries",
  "title": "List Alert Deliveries",
  "category": "Alerts",
  "description": "Email/webhook delivery attempts for one alert (GET /api/alerts/:id/deliveries).",
  "method": "GET",
  "path": "/alerts/:alertId/deliveries",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "alertId": {
     "type": "string"
    }
   },
   "required": [
    "alertId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Alert Deliveries",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "bulk_resolve_alerts",
  "title": "Bulk Resolve Alerts",
  "category": "Alerts",
  "description": "Resolve many alerts at once (POST /api/alerts/bulk-resolve).",
  "method": "POST",
  "path": "/alerts/bulk-resolve",
  "body": [
   "alertIds"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "alertIds": {
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string"
     }
    }
   },
   "required": [
    "alertIds"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Bulk Resolve Alerts",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "get_alert_stats",
  "title": "Get Alert Stats",
  "category": "Alerts",
  "description": "Alert totals by severity and type (GET /api/alerts/stats).",
  "method": "GET",
  "path": "/alerts/stats",
  "queryKeys": [
   "scope"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "scope": {
     "type": "string",
     "enum": [
      "mine",
      "all"
     ]
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Alert Stats",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_server_invites",
  "title": "List Server Invites",
  "category": "Sharing",
  "description": "Pending access invites for a server (GET /api/servers/:id/invites).",
  "method": "GET",
  "path": "/servers/:serverId/invites",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Server Invites",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_server_invite",
  "title": "Create Server Invite",
  "category": "Sharing",
  "description": "Invite someone by email with a permission set (POST /api/servers/:id/invites). Returns the invite link.",
  "method": "POST",
  "path": "/servers/:serverId/invites",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "email": {
     "type": "string",
     "format": "email",
     "pattern": "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$"
    },
    "permissions": {
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string"
     },
     "description": "e.g. [console.read, console.write, file.read]"
    }
   },
   "required": [
    "serverId",
    "email",
    "permissions"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create Server Invite",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_server_invite",
  "title": "Delete Server Invite",
  "category": "Sharing",
  "description": "Cancel a pending invite (DELETE /api/servers/:id/invites/:inviteId).",
  "method": "DELETE",
  "path": "/servers/:serverId/invites/:inviteId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "inviteId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "inviteId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete Server Invite",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "regenerate_server_invite",
  "title": "Regenerate Server Invite",
  "category": "Sharing",
  "description": "Issue a fresh token for a pending invite (POST /api/servers/:id/invites/:inviteId/regenerate).",
  "method": "POST",
  "path": "/servers/:serverId/invites/:inviteId/regenerate",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "inviteId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "inviteId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Regenerate Server Invite",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "preview_invite",
  "title": "Preview Invite",
  "category": "Sharing",
  "description": "Show what an invite token grants without accepting it (GET /api/servers/invites/:token).",
  "method": "GET",
  "path": "/servers/invites/:token",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "token": {
     "type": "string",
     "description": "Invite token from the invite link"
    }
   },
   "required": [
    "token"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Preview Invite",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_server_access",
  "title": "List Server Access",
  "category": "Sharing",
  "description": "Users with direct access to a server and their permissions (GET /api/servers/:id/access).",
  "method": "GET",
  "path": "/servers/:serverId/access",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Server Access",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "grant_server_access",
  "title": "Grant Server Access",
  "category": "Sharing",
  "description": "Give a user permissions on a server, or update their set (POST /api/servers/:id/access).",
  "method": "POST",
  "path": "/servers/:serverId/access",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "targetUserId": {
     "type": "string"
    },
    "permissions": {
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string"
     }
    }
   },
   "required": [
    "serverId",
    "targetUserId",
    "permissions"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Grant Server Access",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "remove_server_access",
  "title": "Remove Server Access",
  "category": "Sharing",
  "description": "Revoke a user's direct access to a server (DELETE /api/servers/:id/access/:userId).",
  "method": "DELETE",
  "path": "/servers/:serverId/access/:targetUserId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "targetUserId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "targetUserId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Remove Server Access",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_my_server_permissions",
  "title": "Get My Server Permissions",
  "category": "Sharing",
  "description": "Effective permissions the API key holder has on one server (GET /api/servers/:id/permissions).",
  "method": "GET",
  "path": "/servers/:serverId/permissions",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get My Server Permissions",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_transfer_candidates",
  "title": "List Transfer Candidates",
  "category": "Sharing",
  "description": "Users eligible to receive server ownership (GET /api/servers/:id/transfer-candidates).",
  "method": "GET",
  "path": "/servers/:serverId/transfer-candidates",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Transfer Candidates",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "transfer_server_ownership",
  "title": "Transfer Server Ownership",
  "category": "Sharing",
  "description": "Transfer server ownership to another user (POST /api/servers/:id/transfer-ownership).",
  "method": "POST",
  "path": "/servers/:serverId/transfer-ownership",
  "body": [
   "newOwnerId"
  ],
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "newOwnerId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "newOwnerId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Transfer Server Ownership",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "get_server_stats",
  "title": "Get Server Stats",
  "category": "Servers",
  "description": "Latest resource snapshot for a server (GET /api/servers/:id/stats).",
  "method": "GET",
  "path": "/servers/:serverId/stats",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Server Stats",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_server_metrics_history",
  "title": "Get Server Metrics History",
  "category": "Servers",
  "description": "Time-series CPU/memory/disk/network history (GET /api/servers/:id/metrics).",
  "method": "GET",
  "path": "/servers/:serverId/metrics",
  "queryKeys": [
   "hours",
   "limit"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "hours": {
     "description": "Lookback window (max 168)",
     "type": "integer",
     "minimum": 1,
     "maximum": 168
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 1000
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Server Metrics History",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "bulk_suspend_servers",
  "title": "Bulk Suspend Servers",
  "category": "Bulk",
  "description": "Suspend up to 100 servers at once (POST /api/servers/bulk/suspend).",
  "method": "POST",
  "path": "/servers/bulk/suspend",
  "body": [
   "serverIds",
   "reason",
   "stopServer"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverIds": {
     "minItems": 1,
     "maxItems": 100,
     "type": "array",
     "items": {
      "type": "string"
     }
    },
    "reason": {
     "description": "Recorded reason (suspend only)",
     "type": "string"
    },
    "stopServer": {
     "description": "Stop running servers first (suspend only)",
     "type": "boolean"
    }
   },
   "required": [
    "serverIds"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Bulk Suspend Servers",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "bulk_unsuspend_servers",
  "title": "Bulk Unsuspend Servers",
  "category": "Bulk",
  "description": "Unsuspend up to 100 servers at once (POST /api/servers/bulk/unsuspend).",
  "method": "POST",
  "path": "/servers/bulk/unsuspend",
  "body": [
   "serverIds"
  ],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverIds": {
     "minItems": 1,
     "maxItems": 100,
     "type": "array",
     "items": {
      "type": "string"
     }
    }
   },
   "required": [
    "serverIds"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Bulk Unsuspend Servers",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "bulk_delete_servers",
  "title": "Bulk Delete Servers",
  "category": "Bulk",
  "description": "Delete up to 100 stopped servers at once (DELETE /api/servers/bulk).",
  "method": "DELETE",
  "path": "/servers/bulk",
  "body": [
   "serverIds"
  ],
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverIds": {
     "minItems": 1,
     "maxItems": 100,
     "type": "array",
     "items": {
      "type": "string"
     }
    }
   },
   "required": [
    "serverIds"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Bulk Delete Servers",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_backup_download",
  "title": "Get Backup Download",
  "category": "Backups",
  "description": "Download URL or stream info for a backup file (GET /api/servers/:id/backups/:backupId/download).",
  "method": "GET",
  "path": "/servers/:serverId/backups/:backupId/download",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "backupId": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "backupId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Backup Download",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_sftp_tokens",
  "title": "List SFTP Tokens",
  "category": "SFTP",
  "description": "Active SFTP tokens for file access to a server (GET /api/sftp/tokens?serverId=...).",
  "method": "GET",
  "path": "/sftp/tokens",
  "queryKeys": [
   "serverId"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List SFTP Tokens",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "search_mods",
  "title": "Search Mods",
  "category": "Mods and plugins",
  "description": "Search Modrinth/CurseForge for mods compatible with a server (GET /api/servers/:id/mod-manager/search).",
  "method": "GET",
  "path": "/servers/:serverId/mod-manager/search",
  "queryKeys": [
   "provider",
   "query",
   "game",
   "gameVersion",
   "loader",
   "target",
   "page"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "provider": {
     "type": "string",
     "description": "modrinth or curseforge"
    },
    "query": {
     "description": "Empty query returns trending",
     "type": "string"
    },
    "game": {
     "type": "string"
    },
    "gameVersion": {
     "type": "string"
    },
    "loader": {
     "description": "e.g. fabric, forge, paper",
     "type": "string"
    },
    "target": {
     "description": "Filter by target, e.g. mods, datapacks, modpack",
     "type": "string"
    },
    "page": {
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "serverId",
    "provider"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Search Mods",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": true
  }
 },
 {
  "name": "install_mod",
  "title": "Install Mod",
  "category": "Mods and plugins",
  "description": "Install a mod version onto a server (POST /api/servers/:id/mod-manager/install). target must be a target enabled for this template, e.g. mods, datapacks, modpack — the API requires it.",
  "method": "POST",
  "path": "/servers/:serverId/mod-manager/install",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "provider": {
     "type": "string"
    },
    "projectId": {
     "type": "string"
    },
    "versionId": {
     "type": "string"
    },
    "game": {
     "type": "string"
    },
    "projectName": {
     "type": "string"
    },
    "target": {
     "type": "string",
     "description": "Mods target enabled for this template, e.g. mods, datapacks, modpack — the API requires it"
    }
   },
   "required": [
    "serverId",
    "provider",
    "projectId",
    "versionId",
    "target"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Install Mod",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": true
  }
 },
 {
  "name": "list_installed_mods",
  "title": "List Installed Mods",
  "category": "Mods and plugins",
  "description": "Mods already installed on a server (GET /api/servers/:id/mod-manager/installed).",
  "method": "GET",
  "path": "/servers/:serverId/mod-manager/installed",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Installed Mods",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "uninstall_mod",
  "title": "Uninstall Mod",
  "category": "Mods and plugins",
  "description": "Remove an installed mod file (POST /api/servers/:id/mod-manager/uninstall).",
  "method": "POST",
  "path": "/servers/:serverId/mod-manager/uninstall",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "filename": {
     "type": "string"
    },
    "target": {
     "description": "Mods target, e.g. mods, datapacks, modpack (defaults to mods)",
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "filename"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Uninstall Mod",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "check_mod_updates",
  "title": "Check Mod Updates",
  "category": "Mods and plugins",
  "description": "Check all installed mods for newer versions (POST /api/servers/:id/mod-manager/check-updates). The server checks every installed mod; no body is read.",
  "method": "POST",
  "path": "/servers/:serverId/mod-manager/check-updates",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Check Mod Updates",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": true
  }
 },
 {
  "name": "search_plugins",
  "title": "Search Plugins",
  "category": "Mods and plugins",
  "description": "Search providers for server plugins (GET /api/servers/:id/plugin-manager/search).",
  "method": "GET",
  "path": "/servers/:serverId/plugin-manager/search",
  "queryKeys": [
   "provider",
   "query",
   "gameVersion",
   "sort",
   "page"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "provider": {
     "type": "string"
    },
    "query": {
     "type": "string"
    },
    "gameVersion": {
     "type": "string"
    },
    "sort": {
     "type": "string"
    },
    "page": {
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "serverId",
    "provider"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Search Plugins",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": true
  }
 },
 {
  "name": "install_plugin",
  "title": "Install Plugin",
  "category": "Mods and plugins",
  "description": "Install a plugin version onto a server (POST /api/servers/:id/plugin-manager/install).",
  "method": "POST",
  "path": "/servers/:serverId/plugin-manager/install",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "provider": {
     "type": "string"
    },
    "projectId": {
     "type": "string"
    },
    "versionId": {
     "type": "string"
    },
    "projectName": {
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "provider",
    "projectId",
    "versionId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Install Plugin",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": true
  }
 },
 {
  "name": "list_installed_plugins",
  "title": "List Installed Plugins",
  "category": "Mods and plugins",
  "description": "Plugins already installed on a server (GET /api/servers/:id/plugin-manager/installed).",
  "method": "GET",
  "path": "/servers/:serverId/plugin-manager/installed",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    }
   },
   "required": [
    "serverId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Installed Plugins",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "uninstall_plugin",
  "title": "Uninstall Plugin",
  "category": "Mods and plugins",
  "description": "Remove an installed plugin file (POST /api/servers/:id/plugin-manager/uninstall).",
  "method": "POST",
  "path": "/servers/:serverId/plugin-manager/uninstall",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "serverId": {
     "type": "string",
     "description": "Server ID (cuid)"
    },
    "filename": {
     "type": "string"
    },
    "target": {
     "description": "Plugin target, e.g. plugins (defaults to plugins)",
     "type": "string"
    }
   },
   "required": [
    "serverId",
    "filename"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Uninstall Plugin",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_audit_logs",
  "title": "List Audit Logs",
  "category": "Audit and errors",
  "description": "Panel audit log with user/action/resource filters (GET /api/admin/audit-logs).",
  "method": "GET",
  "path": "/admin/audit-logs",
  "queryKeys": [
   "page",
   "limit",
   "userId",
   "action",
   "resource",
   "from",
   "to"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "page": {
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "userId": {
     "type": "string"
    },
    "action": {
     "description": "Substring match, e.g. server.start",
     "type": "string"
    },
    "resource": {
     "type": "string"
    },
    "from": {
     "description": "ISO start timestamp",
     "type": "string"
    },
    "to": {
     "description": "ISO end timestamp",
     "type": "string"
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Audit Logs",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_system_errors",
  "title": "List System Errors",
  "category": "Audit and errors",
  "description": "Captured panel/agent errors with level and resolution filters (GET /api/admin/system-errors).",
  "method": "GET",
  "path": "/admin/system-errors",
  "queryKeys": [
   "page",
   "limit",
   "level",
   "component",
   "nodeId",
   "resolved",
   "from",
   "to"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "page": {
     "type": "integer",
     "minimum": 1,
     "maximum": 9007199254740991
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "level": {
     "description": "error, warn, or critical",
     "type": "string"
    },
    "component": {
     "description": "Substring match, e.g. WebSocketGateway",
     "type": "string"
    },
    "nodeId": {
     "type": "string"
    },
    "resolved": {
     "type": "boolean"
    },
    "from": {
     "type": "string"
    },
    "to": {
     "type": "string"
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List System Errors",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "resolve_system_error",
  "title": "Resolve System Error",
  "category": "Audit and errors",
  "description": "Mark one system error resolved (POST /api/admin/system-errors/:id/resolve).",
  "method": "POST",
  "path": "/admin/system-errors/:errorId/resolve",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "errorId": {
     "type": "string"
    }
   },
   "required": [
    "errorId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Resolve System Error",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "resolve_all_system_errors",
  "title": "Resolve All System Errors",
  "category": "Audit and errors",
  "description": "Mark all currently unresolved system errors resolved (POST /api/admin/system-errors/resolve-all).",
  "method": "POST",
  "path": "/admin/system-errors/resolve-all",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Resolve All System Errors",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "list_db_hosts",
  "title": "List DB Hosts",
  "category": "Database hosts",
  "description": "MySQL/Postgres hosts the panel can provision from (GET /api/admin/database-hosts).",
  "method": "GET",
  "path": "/admin/database-hosts",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List DB Hosts",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "create_db_host",
  "title": "Create DB Host",
  "category": "Database hosts",
  "description": "Register a database host (POST /api/admin/database-hosts).",
  "method": "POST",
  "path": "/admin/database-hosts",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string",
     "minLength": 3
    },
    "host": {
     "type": "string"
    },
    "username": {
     "type": "string"
    },
    "password": {
     "type": "string"
    },
    "port": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535
    },
    "engine": {
     "type": "string",
     "enum": [
      "mysql",
      "postgresql",
      "postgres"
     ]
    },
    "database": {
     "type": "string"
    }
   },
   "required": [
    "name",
    "host",
    "username",
    "password"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Create DB Host",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "update_db_host",
  "title": "Update DB Host",
  "category": "Database hosts",
  "description": "Update a database host (PUT /api/admin/database-hosts/:id).",
  "method": "PUT",
  "path": "/admin/database-hosts/:hostId",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "hostId": {
     "type": "string"
    },
    "name": {
     "type": "string"
    },
    "host": {
     "type": "string"
    },
    "port": {
     "type": "integer",
     "minimum": 1,
     "maximum": 65535
    },
    "username": {
     "type": "string"
    },
    "password": {
     "type": "string"
    }
   },
   "required": [
    "hostId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Update DB Host",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "delete_db_host",
  "title": "Delete DB Host",
  "category": "Database hosts",
  "description": "Delete a database host with no live databases (DELETE /api/admin/database-hosts/:id).",
  "method": "DELETE",
  "path": "/admin/database-hosts/:hostId",
  "destructive": true,
  "readOnly": false,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "hostId": {
     "type": "string"
    }
   },
   "required": [
    "hostId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Delete DB Host",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "ping_db_host",
  "title": "Ping DB Host",
  "category": "Database hosts",
  "description": "Test connectivity to a database host (GET /api/admin/database-hosts/:id/ping).",
  "method": "GET",
  "path": "/admin/database-hosts/:hostId/ping",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "hostId": {
     "type": "string"
    }
   },
   "required": [
    "hostId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Ping DB Host",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "list_panel_plugins",
  "title": "List Panel Plugins",
  "category": "Panel plugins",
  "description": "Installed panel plugins with status and consent state (GET /api/plugins).",
  "method": "GET",
  "path": "/plugins",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Panel Plugins",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_panel_plugin",
  "title": "Get Panel Plugin",
  "category": "Panel plugins",
  "description": "One plugin's capabilities, config, and permission state (GET /api/plugins/:name).",
  "method": "GET",
  "path": "/plugins/:name",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    }
   },
   "required": [
    "name"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Panel Plugin",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "set_panel_plugin_enabled",
  "title": "Set Panel Plugin Enabled",
  "category": "Panel plugins",
  "description": "Enable or disable a plugin. Enabling may require safety disclaimer acceptance (POST /api/plugins/:name/enable).",
  "method": "POST",
  "path": "/plugins/:name/enable",
  "body": "plugin-enable",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    },
    "enabled": {
     "type": "boolean"
    },
    "disclaimerVersion": {
     "description": "Safety disclaimer version being accepted, when prompted",
     "type": "string"
    }
   },
   "required": [
    "name",
    "enabled"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Set Panel Plugin Enabled",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "reload_panel_plugin",
  "title": "Reload Panel Plugin",
  "category": "Panel plugins",
  "description": "Hot-reload a plugin without restarting the panel (POST /api/plugins/:name/reload).",
  "method": "POST",
  "path": "/plugins/:name/reload",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "name": {
     "type": "string"
    }
   },
   "required": [
    "name"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Reload Panel Plugin",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "install_panel_plugin",
  "title": "Install Panel Plugin",
  "category": "Panel plugins",
  "description": "Download and stage a plugin package; it stays inert until enabled (POST /api/plugins/install).",
  "method": "POST",
  "path": "/plugins/install",
  "body": "rest",
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "url": {
     "type": "string",
     "format": "uri"
    },
    "sha256": {
     "type": "string",
     "pattern": "^[0-9a-fA-F]{64}$"
    }
   },
   "required": [
    "url"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Install Panel Plugin",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": true
  }
 },
 {
  "name": "browse_plugin_marketplace",
  "title": "Browse Plugin Marketplace",
  "category": "Panel plugins",
  "description": "Browse configured plugin marketplace indexes (GET /api/plugins/marketplace).",
  "method": "GET",
  "path": "/plugins/marketplace",
  "queryKeys": [
   "forceRefresh"
  ],
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {
    "forceRefresh": {
     "type": "boolean"
    }
   },
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Browse Plugin Marketplace",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": true
  }
 },
 {
  "name": "list_migration_jobs",
  "title": "List Migration Jobs",
  "category": "Migration",
  "description": "Pterodactyl migration jobs (GET /api/admin/migration).",
  "method": "GET",
  "path": "/admin/migration",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "List Migration Jobs",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_migration_job",
  "title": "Get Migration Job",
  "category": "Migration",
  "description": "One migration job with status (GET /api/admin/migration/:jobId).",
  "method": "GET",
  "path": "/admin/migration/:jobId",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "jobId": {
     "type": "string"
    }
   },
   "required": [
    "jobId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Migration Job",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "get_migration_steps",
  "title": "Get Migration Steps",
  "category": "Migration",
  "description": "Step-level progress of a migration job (GET /api/admin/migration/:jobId/steps).",
  "method": "GET",
  "path": "/admin/migration/:jobId/steps",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "jobId": {
     "type": "string"
    }
   },
   "required": [
    "jobId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Migration Steps",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 },
 {
  "name": "pause_migration_job",
  "title": "Pause Migration Job",
  "category": "Migration",
  "description": "Pause a running migration job (POST /api/admin/migration/:jobId/pause).",
  "method": "POST",
  "path": "/admin/migration/:jobId/pause",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "jobId": {
     "type": "string"
    }
   },
   "required": [
    "jobId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Pause Migration Job",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "resume_migration_job",
  "title": "Resume Migration Job",
  "category": "Migration",
  "description": "Resume a paused migration job (POST /api/admin/migration/:jobId/resume).",
  "method": "POST",
  "path": "/admin/migration/:jobId/resume",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "jobId": {
     "type": "string"
    }
   },
   "required": [
    "jobId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Resume Migration Job",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "cancel_migration_job",
  "title": "Cancel Migration Job",
  "category": "Migration",
  "description": "Cancel a migration job (POST /api/admin/migration/:jobId/cancel).",
  "method": "POST",
  "path": "/admin/migration/:jobId/cancel",
  "body": [],
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "jobId": {
     "type": "string"
    }
   },
   "required": [
    "jobId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Cancel Migration Job",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "retry_migration_step",
  "title": "Retry Migration Step",
  "category": "Migration",
  "description": "Retry one failed migration step (POST /api/admin/migration/:jobId/retry/:stepId).",
  "method": "POST",
  "path": "/admin/migration/:jobId/retry/:stepId",
  "body": [],
  "destructive": false,
  "readOnly": false,
  "idempotent": false,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {
    "jobId": {
     "type": "string"
    },
    "stepId": {
     "type": "string"
    }
   },
   "required": [
    "jobId",
    "stepId"
   ],
   "additionalProperties": false
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Retry Migration Step",
   "readOnlyHint": false,
   "destructiveHint": false,
   "idempotentHint": false,
   "openWorldHint": false
  }
 },
 {
  "name": "get_update_status",
  "title": "Get Update Status",
  "category": "System",
  "description": "Panel version, latest release, and update availability (GET /api/admin/update/status).",
  "method": "GET",
  "path": "/admin/update/status",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Update Status",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": true
  }
 },
 {
  "name": "trigger_panel_update",
  "title": "Trigger Panel Update",
  "category": "System",
  "description": "Start a panel update. Disruptive: run only with approval (POST /api/admin/update/trigger).",
  "method": "POST",
  "path": "/admin/update/trigger",
  "body": [],
  "destructive": true,
  "readOnly": false,
  "idempotent": false,
  "openWorld": true,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Trigger Panel Update",
   "readOnlyHint": false,
   "destructiveHint": true,
   "idempotentHint": false,
   "openWorldHint": true
  }
 },
 {
  "name": "get_provider_key_status",
  "title": "Get Provider Key Status",
  "category": "System",
  "description": "Which mod-provider API keys are configured, booleans only (GET /api/providers/status).",
  "method": "GET",
  "path": "/providers/status",
  "destructive": false,
  "readOnly": true,
  "idempotent": true,
  "openWorld": false,
  "inputSchema": {
   "type": "object",
   "properties": {},
   "additionalProperties": false,
   "required": []
  },
  "outputSchema": {
   "type": [
    "object",
    "array",
    "string",
    "number",
    "boolean",
    "null"
   ],
   "description": "JSON value returned by the Catalyst API"
  },
  "annotations": {
   "title": "Get Provider Key Status",
   "readOnlyHint": true,
   "destructiveHint": false,
   "idempotentHint": true,
   "openWorldHint": false
  }
 }
];
