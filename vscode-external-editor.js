"use strict";

const crypto = require("crypto");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { spawn } = require("child_process");

module.exports = function (RED) {
    const PLUGIN_ID = "vscode-external-editor";
    const WORKSPACE_FOLDER_NAME = "vscode-node-red-workspace";
    const MAPPING_FILE_NAME = "node-mapping.json";

    const SUPPORTED_TYPES = {
        function: { field: "func", extension: ".js" },
        template: { field: "template", extension: ".html" }
    };

    const userDir = RED.settings.userDir || process.cwd();
    const workspaceRoot = path.join(userDir, WORKSPACE_FOLDER_NAME);
    const mappingFilePath = path.join(workspaceRoot, MAPPING_FILE_NAME);

    const mappingState = {
        version: 1,
        workspaceRoot,
        updatedAt: new Date().toISOString(),
        nodes: {}
    };

    const fileWatchers = new Map();
    const pendingSyncTimers = new Map();
    const selfWriteGuards = new Map();

    let initPromise = null;
    let flowsStartedListener = null;

    RED.plugins.registerPlugin(PLUGIN_ID, {
        type: "node-red-vscode-external-editor",
        onadd: function () {
            logInfo("Plugin registered");
        },
        onremove: function () {
            detachRuntimeListeners();
            stopAllWatchers();
            logInfo("Plugin removed");
        }
    });

    RED.httpAdmin.post(
        "/vscode-external-editor/open",
        RED.auth.needsPermission("flows.write"),
        async function (req, res) {
            try {
                await ensureInitialized();

                const nodeId = String(req.body?.nodeId || "").trim();
                const nodeType = String(req.body?.nodeType || "").trim();
                const nodeName = String(req.body?.nodeName || "").trim();
                const content = typeof req.body?.content === "string" ? req.body.content : "";

                validateSupportedNode(nodeId, nodeType);

                const entry = await upsertMappingEntry(nodeId, nodeType, nodeName);
                await writeNodeFile(entry, content, "node-red");
                await openInVSCode(entry.filePath);

                res.json({
                    ok: true,
                    filePath: entry.filePath,
                    nodeId,
                    nodeType,
                    workspaceRoot
                });
            } catch (error) {
                logError("open endpoint failed", error);
                res.status(500).json({
                    ok: false,
                    message: error.message
                });
            }
        }
    );

    ensureInitialized().catch((error) => {
        logError("initialization failed", error);
    });

    async function ensureInitialized() {
        if (!initPromise) {
            initPromise = initialize();
        }
        return initPromise;
    }

    async function initialize() {
        await fsp.mkdir(workspaceRoot, { recursive: true });
        await fsp.mkdir(path.join(workspaceRoot, "function"), { recursive: true });
        await fsp.mkdir(path.join(workspaceRoot, "template"), { recursive: true });

        await loadMappingFile();

        for (const [nodeId, entry] of Object.entries(mappingState.nodes)) {
            if (!isValidEntry(entry)) {
                delete mappingState.nodes[nodeId];
                continue;
            }
            ensureFileWatcher(entry);
        }

        await persistMappingFile();
        attachRuntimeListeners();
        logInfo(`Initialized workspace: ${workspaceRoot}`);
    }

    function attachRuntimeListeners() {
        if (flowsStartedListener) {
            return;
        }

        flowsStartedListener = function (event) {
            syncMappedNodesFromRuntime(event).catch((error) => {
                logError("Runtime -> file sync failed", error);
            });
        };

        RED.events.on("flows:started", flowsStartedListener);
    }

    function detachRuntimeListeners() {
        if (flowsStartedListener) {
            RED.events.off("flows:started", flowsStartedListener);
            flowsStartedListener = null;
        }
    }

    function validateSupportedNode(nodeId, nodeType) {
        if (!nodeId) {
            throw new Error("Missing nodeId");
        }
        if (!SUPPORTED_TYPES[nodeType]) {
            throw new Error(`Unsupported nodeType: ${nodeType}`);
        }
    }

    function isValidEntry(entry) {
        if (!entry || typeof entry !== "object") {
            return false;
        }
        if (!entry.nodeId || !entry.nodeType || !entry.filePath) {
            return false;
        }
        if (!SUPPORTED_TYPES[entry.nodeType]) {
            return false;
        }
        return true;
    }

    async function upsertMappingEntry(nodeId, nodeType, nodeName) {
        const existing = mappingState.nodes[nodeId];
        const spec = SUPPORTED_TYPES[nodeType];
        const effectiveName = sanitizeBaseName(nodeName || existing?.nodeName || "");
        const filePath = buildNodeFilePath(nodeType, nodeId, effectiveName, spec.extension);

        const entry = {
            nodeId,
            nodeType,
            nodeName: effectiveName,
            field: spec.field,
            extension: spec.extension,
            filePath,
            lastKnownHash: existing?.lastKnownHash || "",
            lastSource: existing?.lastSource || "unknown",
            updatedAt: new Date().toISOString()
        };

        if (existing && existing.filePath && existing.filePath !== filePath) {
            await migrateNodeFilePath(existing.filePath, filePath);
            const previousWatcher = fileWatchers.get(existing.filePath);
            if (previousWatcher) {
                try {
                    previousWatcher.close();
                } catch (error) {
                    // no-op
                }
                fileWatchers.delete(existing.filePath);
            }
        }

        mappingState.nodes[nodeId] = entry;
        ensureFileWatcher(entry);
        await persistMappingFile();
        return entry;
    }

    async function loadMappingFile() {
        try {
            const raw = await fsp.readFile(mappingFilePath, "utf8");
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && parsed.nodes && typeof parsed.nodes === "object") {
                mappingState.version = parsed.version || 1;
                mappingState.workspaceRoot = parsed.workspaceRoot || workspaceRoot;
                mappingState.updatedAt = parsed.updatedAt || new Date().toISOString();
                mappingState.nodes = parsed.nodes;
                return;
            }
        } catch (error) {
            if (error.code !== "ENOENT") {
                logWarn(`Could not read mapping file, creating fresh one: ${error.message}`);
            }
        }

        mappingState.version = 1;
        mappingState.workspaceRoot = workspaceRoot;
        mappingState.updatedAt = new Date().toISOString();
        mappingState.nodes = {};
    }

    async function persistMappingFile() {
        mappingState.updatedAt = new Date().toISOString();
        const payload = JSON.stringify(mappingState, null, 2);
        await fsp.writeFile(mappingFilePath, payload, "utf8");
    }

    async function migrateNodeFilePath(oldPath, newPath) {
        if (oldPath === newPath) {
            return;
        }
        await fsp.mkdir(path.dirname(newPath), { recursive: true });
        try {
            await fsp.rename(oldPath, newPath);
            return;
        } catch (error) {
            if (error.code !== "ENOENT") {
                logWarn(`Rename failed (${oldPath} -> ${newPath}): ${error.message}`);
            }
        }
        try {
            const content = await fsp.readFile(oldPath, "utf8");
            await fsp.writeFile(newPath, content, "utf8");
            await fsp.unlink(oldPath);
        } catch (error) {
            if (error.code !== "ENOENT") {
                logWarn(`File migration fallback failed (${oldPath} -> ${newPath}): ${error.message}`);
            }
        }
    }

    function ensureFileWatcher(entry) {
        const existingWatcher = fileWatchers.get(entry.filePath);
        if (existingWatcher) {
            return;
        }

        try {
            const watcher = fs.watch(entry.filePath, { persistent: true }, (eventType) => {
                scheduleSyncFromFile(entry.nodeId);
                if (eventType === "rename") {
                    // Some editors replace files atomically; re-arm the watcher.
                    const oldWatcher = fileWatchers.get(entry.filePath);
                    if (oldWatcher) {
                        try {
                            oldWatcher.close();
                        } catch (error) {
                            // no-op
                        }
                        fileWatchers.delete(entry.filePath);
                    }
                    setTimeout(() => ensureFileWatcher(entry), 100);
                }
            });

            watcher.on("error", (error) => {
                logWarn(`Watcher error for ${entry.filePath}: ${error.message}`);
            });

            fileWatchers.set(entry.filePath, watcher);
        } catch (error) {
            if (error.code !== "ENOENT") {
                logWarn(`Could not watch file ${entry.filePath}: ${error.message}`);
            }
        }
    }

    function stopAllWatchers() {
        for (const watcher of fileWatchers.values()) {
            try {
                watcher.close();
            } catch (error) {
                // no-op
            }
        }
        fileWatchers.clear();

        for (const timer of pendingSyncTimers.values()) {
            clearTimeout(timer);
        }
        pendingSyncTimers.clear();
        selfWriteGuards.clear();
    }

    function scheduleSyncFromFile(nodeId) {
        const existingTimer = pendingSyncTimers.get(nodeId);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        const timer = setTimeout(() => {
            pendingSyncTimers.delete(nodeId);
            syncNodeFromFile(nodeId).catch((error) => {
                logError(`Failed syncing node ${nodeId}`, error);
            });
        }, 250);

        pendingSyncTimers.set(nodeId, timer);
    }

    async function writeNodeFile(entry, content, source) {
        const normalized = String(content || "");
        const hash = hashText(normalized);

        await fsp.mkdir(path.dirname(entry.filePath), { recursive: true });

        const previousGuard = selfWriteGuards.get(entry.filePath);
        if (previousGuard?.timeoutId) {
            clearTimeout(previousGuard.timeoutId);
        }

        const timeoutId = setTimeout(() => {
            const current = selfWriteGuards.get(entry.filePath);
            if (current && current.hash === hash) {
                selfWriteGuards.delete(entry.filePath);
            }
        }, 2000);

        selfWriteGuards.set(entry.filePath, {
            hash,
            until: Date.now() + 2000,
            timeoutId
        });

        await fsp.writeFile(entry.filePath, normalized, "utf8");

        entry.lastKnownHash = hash;
        entry.lastSource = source;
        entry.updatedAt = new Date().toISOString();
        mappingState.nodes[entry.nodeId] = entry;
        await persistMappingFile();

        ensureFileWatcher(entry);
    }

    async function syncNodeFromFile(nodeId) {
        const entry = mappingState.nodes[nodeId];
        if (!entry || !isValidEntry(entry)) {
            return;
        }

        let text;
        try {
            text = await fsp.readFile(entry.filePath, "utf8");
        } catch (error) {
            if (error.code !== "ENOENT") {
                logWarn(`Could not read changed file ${entry.filePath}: ${error.message}`);
            }
            return;
        }

        const hash = hashText(text);

        const guard = selfWriteGuards.get(entry.filePath);
        if (guard && Date.now() <= guard.until && guard.hash === hash) {
            return;
        }

        if (entry.lastKnownHash && entry.lastKnownHash === hash) {
            return;
        }

        const updated = await updateNodeAndDeploy(entry.nodeId, entry.nodeType, entry.field, text);
        if (!updated) {
            return;
        }

        entry.lastKnownHash = hash;
        entry.lastSource = "vscode";
        entry.updatedAt = new Date().toISOString();
        mappingState.nodes[entry.nodeId] = entry;
        await persistMappingFile();

        logInfo(`Synced file change -> node ${entry.nodeId} (${entry.nodeType}) with nodes deploy`);
    }

    async function syncMappedNodesFromRuntime(event) {
        const nodeIds = Object.keys(mappingState.nodes);
        if (nodeIds.length === 0) {
            return;
        }

        const changedSet = getChangedNodeIdSet(event);
        const shouldFilterByChangedSet = changedSet.size > 0;

        const flowState = await getFlows();
        const flows = Array.isArray(flowState.flows) ? flowState.flows : flowState;
        if (!Array.isArray(flows)) {
            return;
        }

        const nodeById = new Map();
        for (const n of flows) {
            if (n && n.id) {
                nodeById.set(n.id, n);
            }
        }

        for (const nodeId of nodeIds) {
            if (shouldFilterByChangedSet && !changedSet.has(nodeId)) {
                continue;
            }

            const entry = mappingState.nodes[nodeId];
            if (!isValidEntry(entry)) {
                continue;
            }

            const node = nodeById.get(nodeId);
            if (!node) {
                continue;
            }
            if (node.type !== entry.nodeType) {
                continue;
            }

            const runtimeName = sanitizeBaseName(node.name || "");
            const desiredPath = buildNodeFilePath(entry.nodeType, entry.nodeId, runtimeName, entry.extension);
            if (entry.filePath !== desiredPath) {
                await migrateNodeFilePath(entry.filePath, desiredPath);
                const oldWatcher = fileWatchers.get(entry.filePath);
                if (oldWatcher) {
                    try {
                        oldWatcher.close();
                    } catch (error) {
                        // no-op
                    }
                    fileWatchers.delete(entry.filePath);
                }
                entry.filePath = desiredPath;
                entry.nodeName = runtimeName;
                ensureFileWatcher(entry);
            }

            const value = typeof node[entry.field] === "string" ? node[entry.field] : "";
            const hash = hashText(value);
            if (entry.lastKnownHash && entry.lastKnownHash === hash) {
                mappingState.nodes[entry.nodeId] = entry;
                continue;
            }

            await writeNodeFile(entry, value, "node-red-runtime");
            logInfo(`Synced runtime deploy -> file ${entry.filePath}`);
        }

        await persistMappingFile();
    }

    function getChangedNodeIdSet(event) {
        const result = new Set();
        const diff = event && event.diff ? event.diff : null;
        if (!diff) {
            return result;
        }
        const keys = ["added", "changed", "rewired", "linked", "removed"];
        for (const key of keys) {
            const items = diff[key];
            if (!Array.isArray(items)) {
                continue;
            }
            for (const id of items) {
                result.add(id);
            }
        }
        return result;
    }

    async function updateNodeAndDeploy(nodeId, nodeType, field, value) {
        let attempts = 0;

        while (attempts < 2) {
            attempts += 1;

            const flowState = await getFlows();
            const flows = Array.isArray(flowState.flows) ? flowState.flows : flowState;

            if (!Array.isArray(flows)) {
                throw new Error("Unexpected /flows response format");
            }

            const index = flows.findIndex((n) => n && n.id === nodeId);
            if (index === -1) {
                logWarn(`Node ${nodeId} not found in active flows; skip sync`);
                return false;
            }

            const target = flows[index];
            if (target.type !== nodeType) {
                logWarn(`Node type mismatch for ${nodeId}: expected ${nodeType}, found ${target.type}`);
                return false;
            }

            if (target[field] === value) {
                return true;
            }

            const updatedFlows = flows.slice();
            updatedFlows[index] = Object.assign({}, target, { [field]: value });

            try {
                await setFlows(flowState.rev, updatedFlows, "nodes");
                return true;
            } catch (error) {
                if (error.status === 409 && attempts < 2) {
                    logWarn(`Flow revision conflict while updating ${nodeId}; retrying`);
                    continue;
                }
                throw error;
            }
        }

        return false;
    }

    async function getFlows() {
        return callAdminApi("/flows", {
            method: "GET",
            headers: {
                "Node-RED-API-Version": "v2"
            }
        });
    }

    async function setFlows(rev, flows, deploymentType) {
        return callAdminApi("/flows", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Node-RED-API-Version": "v2",
                "Node-RED-Deployment-Type": deploymentType || "nodes"
            },
            body: JSON.stringify({ rev, flows })
        });
    }

    async function callAdminApi(endpointPath, options) {
        const baseUrl = getAdminBaseUrl();
        const url = `${baseUrl}${endpointPath}`;
        const response = await fetch(url, {
            method: options.method || "GET",
            headers: options.headers || {},
            body: options.body
        });

        const bodyText = await response.text();
        const bodyJson = parseJsonOrNull(bodyText);

        if (!response.ok) {
            const error = new Error(`HTTP ${response.status} calling ${endpointPath}`);
            error.status = response.status;
            error.body = bodyJson || bodyText;
            throw error;
        }

        return bodyJson || {};
    }

    function getAdminBaseUrl() {
        const rawPort = RED.settings.uiPort || process.env.PORT || 1880;
        const port = Number(rawPort);
        const protocol = RED.settings.https ? "https" : "http";

        let host = RED.settings.uiHost || "127.0.0.1";
        if (host === "0.0.0.0" || host === "::") {
            host = "127.0.0.1";
        }

        let adminRoot = RED.settings.httpAdminRoot;
        if (adminRoot === false) {
            throw new Error("httpAdminRoot is disabled; plugin cannot call /flows API");
        }
        if (!adminRoot || adminRoot === "/") {
            adminRoot = "";
        } else if (!adminRoot.startsWith("/")) {
            adminRoot = `/${adminRoot}`;
        }

        return `${protocol}://${host}:${port}${adminRoot}`;
    }

    async function openInVSCode(filePath) {
        await new Promise((resolve, reject) => {
            const child = spawn("code", ["-g", filePath], {
                detached: true,
                stdio: "ignore"
            });

            child.on("error", (error) => {
                reject(error);
            });

            child.unref();
            resolve();
        });
    }

    function parseJsonOrNull(text) {
        if (!text) {
            return null;
        }
        try {
            return JSON.parse(text);
        } catch (error) {
            return null;
        }
    }

    function hashText(text) {
        return crypto.createHash("sha256").update(text, "utf8").digest("hex");
    }

    function sanitizeSegment(value) {
        return String(value).replace(/[^a-zA-Z0-9._-]/g, "_");
    }

    function sanitizeBaseName(value) {
        const normalized = sanitizeSegment(String(value || "").trim());
        return normalized || "unnamed";
    }

    function buildNodeFilePath(nodeType, nodeId, nodeName, extension) {
        const safeName = sanitizeBaseName(nodeName);
        const safeId = sanitizeSegment(nodeId);
        const filename = `${safeName}__${safeId}${extension}`;
        return path.join(workspaceRoot, nodeType, filename);
    }

    function logInfo(message) {
        RED.log.info(`[${PLUGIN_ID}] ${message}`);
    }

    function logWarn(message) {
        RED.log.warn(`[${PLUGIN_ID}] ${message}`);
    }

    function logError(message, error) {
        const details = error && error.stack ? error.stack : error;
        RED.log.error(`[${PLUGIN_ID}] ${message}: ${details}`);
    }
};
