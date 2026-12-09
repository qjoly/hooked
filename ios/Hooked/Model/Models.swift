import Foundation

enum SessionState: String, Sendable {
    case attention, waiting, working, background, idle, ended, past, unknown

    init(_ raw: String?) { self = raw.flatMap(SessionState.init(rawValue:)) ?? .unknown }
}

struct QuestionOption: Equatable, Sendable {
    let label: String
    let description: String?
}

struct Question: Equatable, Sendable {
    let question: String
    let header: String?
    let multiSelect: Bool
    let options: [QuestionOption]

    init(_ j: JSON) {
        question = j["question"].string ?? ""
        header = j["header"].text
        multiSelect = j["multiSelect"].bool
        options = j["options"].array.map { QuestionOption(label: $0["label"].string ?? $0.string ?? "", description: $0["description"].text) }
    }
}

struct PendingQuestion: Equatable, Sendable {
    let id: String
    let kind: String
    let toolName: String?
    let questions: [Question]

    var isPermission: Bool { kind == "permission" }

    init?(_ j: JSON) {
        guard j.object != nil else { return nil }
        id = j["id"].string ?? ""
        kind = j["kind"].string ?? "question"
        toolName = j["toolName"].text
        questions = j["questions"].array.map(Question.init)
    }
}

struct PendingPlan: Equatable, Sendable {
    let id: String
    let plan: String

    init?(_ j: JSON) {
        guard j.object != nil else { return nil }
        id = j["id"].string ?? ""
        plan = j["plan"].string ?? ""
    }
}

/// A pull request the agent asked to open (request_pr_approval, server/prApprovals.js).
struct PendingPr: Equatable, Sendable {
    let id: String
    let repo: String
    let head: String
    let base: String
    let title: String
    let body: String
    let context: String?
    let workdir: String?
    let draft: Bool

    init?(_ j: JSON) {
        guard j.object != nil, let id = j["id"].text else { return nil }
        self.id = id
        repo = j["repo"].string ?? ""
        head = j["head"].string ?? ""
        base = j["base"].string ?? ""
        title = j["title"].string ?? ""
        body = j["body"].string ?? ""
        context = j["context"].text
        workdir = j["workdir"].text
        draft = j["draft"].bool
    }
}

/// One file of a PR approval's branch diff (/api/pr-approval/changes).
struct PrFile: Identifiable, Equatable, Sendable {
    var id: String { file }
    let file: String
    let path: String
    let badge: String?
    let binary: Bool
    let old: String
    let new: String
}

struct PrChanges: Equatable, Sendable {
    let files: [PrFile]
    let commits: Int

    init(_ j: JSON) {
        let root = j["root"].text
        files = j["changes"].array.compactMap { c in
            guard let file = c["file"].text else { return nil }
            let rel = root.flatMap { file.hasPrefix($0 + "/") ? String(file.dropFirst($0.count + 1)) : nil }
            let op = c["ops"].array.first ?? .null
            return PrFile(file: file, path: rel ?? c["name"].text ?? file, badge: c["badge"].text, binary: c["binary"].bool,
                          old: op["old"].string ?? "", new: op["new"].string ?? "")
        }
        commits = j["commits"].array.count
    }
}

struct SessionGroup: Equatable, Sendable {
    let mother: String?
    let name: String?
    let members: [String]
}

struct TodoSummary: Equatable, Sendable {
    let total: Int
    let done: Int
    let current: String?
}

struct Session: Identifiable, Equatable, Sendable {
    let id: String
    let title: String?
    let projectName: String?
    let project: String?
    let gitBranch: String?
    let state: SessionState
    let live: Bool
    let currentTool: String?
    let activity: String?
    let lastActivity: Date?
    let lastPrompt: String?
    let lastReply: String?
    let model: String?
    let effort: String?
    let hasQuestion: Bool
    let hasPlan: Bool
    let question: PendingQuestion?
    let pr: PendingPr?
    let cost: Double?
    let followup: String?
    let group: SessionGroup?
    let todo: TodoSummary?
    /// The hub machine the session runs on (multi-machine hub), nil for the service's own.
    let node: String?
    let nodeLabel: String?

    init(_ j: JSON) {
        id = j["id"].string ?? ""
        // The server falls back to a French placeholder when there is no title at all.
        let t = j["title"].text
        title = t == "(sans titre)" ? nil : t
        projectName = j["projectName"].text
        project = j["project"].text
        gitBranch = j["gitBranch"].text
        state = SessionState(j["state"].string)
        live = j["live"].bool
        currentTool = j["currentTool"].text
        activity = j["activity"].text
        lastActivity = j["lastActivity"].date ?? j["lastTs"].date
        lastPrompt = j["lastPrompt"].text
        lastReply = j["lastReply"].text
        model = j["model"].text
        effort = j["effort"].text
        question = PendingQuestion(j["question"])
        hasQuestion = j["hasQuestion"].bool || question != nil
        hasPlan = j["hasPlan"].bool
        pr = PendingPr(j["pr"]) ?? PendingPr(j["pendingPr"])
        cost = j["cost"].double
        followup = j["followup"].text ?? j["followupSuggestion"].text
        let g = j["group"]
        group = g.object == nil ? nil : SessionGroup(mother: g["mother"].text, name: g["name"].text, members: g["members"].array.compactMap(\.string))
        let td = j["todo"]
        todo = td.object == nil ? nil : TodoSummary(total: td["total"].int ?? 0, done: td["done"].int ?? 0, current: td["current"].text)
        node = j["node"].text
        nodeLabel = j["nodeLabel"].text
    }

    /// The machine badge of a hub machine's session, nil for a local one.
    var machineLabel: String? { node.map { nodeLabel ?? $0 } }

    var motherId: String { group?.mother ?? id }

    var displayTitle: String { title ?? lastPrompt ?? projectName ?? "Untitled session" }

    var hasPr: Bool { pr != nil }

    var needsYou: Bool { state == .attention || state == .waiting || hasQuestion || hasPlan || hasPr }

    /// Fields whose change means the open conversation is stale.
    var changeKey: String {
        "\(lastActivity?.timeIntervalSince1970 ?? 0)|\(hasQuestion)|\(hasPlan)|\(pr?.id ?? "")|\(followup ?? "")|\(state.rawValue)|\(live)"
    }
}

struct Tool: Equatable, Sendable {
    let id: String?
    let name: String
    let detail: String?
    let inputText: String?
    let result: String?

    init(_ j: JSON) {
        id = j["id"].text
        name = j["name"].string ?? "tool"
        detail = j["detail"].text
        inputText = j["inputText"].text
        let r = j["result"]
        result = r.isNull ? nil : (r.string ?? r.display)
    }
}

extension Tool {
    /// The session a start_session call launched (hooked MCP tool or pi's hooked_start_session).
    var launchedSession: String? {
        guard name.hasSuffix("start_session"), let r = result else { return nil }
        return SessionLink.firstId(in: r)
    }
}

/// hooked deep links: `/session/<uuid>`, relative or on any host.
enum SessionLink {
    private static let re = try! NSRegularExpression(pattern: #"(?:/session/|"sessionId"\s*:\s*")([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"#)

    static func firstId(in text: String) -> String? {
        let ns = text as NSString
        guard let m = re.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return ns.substring(with: m.range(at: 1)).lowercased()
    }

    static func id(of url: URL) -> String? {
        let parts = url.pathComponents
        guard let i = parts.firstIndex(of: "session"), i + 1 < parts.count else { return nil }
        return firstId(in: "/session/" + parts[i + 1])
    }
}

enum MessagePart: Equatable, Sendable {
    case text(String)
    case tool(Tool)
}

struct Message: Identifiable, Equatable, Sendable {
    let id: Int
    let role: String
    var ts: Date?
    var text: String
    var truncated: Bool
    var tools: [Tool]
    var parts: [MessagePart]
    let kind: String?
    let auto: Bool

    init(index: Int, _ j: JSON) {
        id = index
        role = j["role"].string ?? "system"
        ts = j["ts"].date
        text = j["text"].string ?? ""
        truncated = j["truncated"].bool
        tools = j["tools"].array.map(Tool.init)
        parts = j["parts"].array.compactMap { p in
            switch p["type"].string {
            case "text": return p["text"].text.map(MessagePart.text)
            case "tool": return p["tool"].object == nil ? nil : .tool(Tool(p["tool"]))
            default: return nil
            }
        }
        kind = j["kind"].text
        auto = j["auto"].bool
    }

    /// Parts to render, rebuilt from text + tools when the server sent none.
    var renderParts: [MessagePart] {
        if !parts.isEmpty { return parts }
        return (text.isEmpty ? [] : [.text(text)]) + tools.map(MessagePart.tool)
    }

    /// Folds consecutive assistant messages into one turn: pi writes one message per tool call.
    static func turns(_ messages: [Message]) -> [Message] {
        var out: [Message] = []
        for m in messages {
            if m.role == "assistant", var last = out.last, last.role == "assistant" {
                last.parts = last.renderParts + m.renderParts
                last.text = [last.text, m.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
                last.tools += m.tools
                last.truncated = last.truncated || m.truncated
                last.ts = m.ts ?? last.ts
                out[out.count - 1] = last
            } else {
                out.append(m)
            }
        }
        return out
    }
}

struct TodoItem: Equatable, Sendable {
    let content: String
    let status: String
    let activeForm: String?

    var done: Bool { status == "completed" }
    var active: Bool { status == "in_progress" }
}

/// Set when the loop guard interrupted a turn: the same tool call failed again and again.
struct Stuck: Equatable, Sendable {
    let tool: String
    let count: Int
}

/// A background job of the session (Bash run_in_background, Monitor, Agent…), /api/session `bgJobs`.
struct BgJob: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let kind: String
    let command: String?
    /// running, completed, failed, stopped, orphaned, expired or fired.
    let status: String
    let startTs: Date?
    let doneAt: Date?
    let exitCode: Int?
    let taskId: String?

    var running: Bool { status == "running" }

    init(index: Int, _ j: JSON) {
        id = j["toolUseId"].text ?? j["taskId"].text ?? "job-\(index)"
        label = j["label"].text ?? j["command"].text ?? j["kind"].text ?? "Job"
        kind = j["kind"].string ?? "bash"
        command = j["command"].text
        status = j["status"].string ?? "running"
        startTs = j["startTs"].date
        doneAt = j["doneAt"].date
        exitCode = j["exitCode"].int
        taskId = j["taskId"].text
    }
}

/// A SKILL.md an agent can load (/api/skills, the Skills extension).
struct Skill: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let description: String
    let source: String
    let provider: String?

    init?(_ j: JSON) {
        guard let id = j["id"].text, let name = j["name"].text else { return nil }
        self.id = id
        self.name = name
        description = j["description"].string ?? ""
        source = j["source"].string ?? ""
        provider = j["provider"].text
    }
}

struct SkillDetail: Equatable, Sendable {
    let skill: Skill
    let version: String?
    let body: String
    let files: [String]

    init?(_ j: JSON) {
        guard let s = Skill(j) else { return nil }
        skill = s
        version = j["meta"]["version"].text
        body = j["body"].string ?? ""
        files = j["files"].array.compactMap(\.text)
    }
}

/// A full-text hit from /api/search.
struct SearchHit: Identifiable, Equatable, Sendable {
    let id: Int
    let sessionId: String
    let role: String
    let ts: Date?
    let snippet: String
}

/// State of a linked GitHub PR or issue, from /api/gh.
struct GhLink: Equatable, Sendable {
    let kind: String
    let state: String
    let title: String
    let reviewDecision: String?

    init?(_ j: JSON) {
        guard j.object != nil else { return nil }
        kind = j["kind"].string ?? "pr"
        state = (j["state"].string ?? "").uppercased()
        title = j["title"].string ?? ""
        reviewDecision = j["reviewDecision"].text
    }
}

/// Image paths the composer prefixes to a user message (hooked's images/ dir), split from its text.
enum MessageImages {
    private static let re = try! NSRegularExpression(pattern: #"(^|\s)(/\S*/images/\S+\.(?:png|jpe?g|gif|webp))(?=\s|$)"#, options: [.caseInsensitive])

    static func split(_ text: String) -> (images: [String], text: String) {
        let ns = text as NSString
        var images: [String] = []
        var out = ""
        var last = 0
        for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let path = m.range(at: 2)
            images.append(ns.substring(with: path))
            out += ns.substring(with: NSRange(location: last, length: path.location - last))
            last = path.location + path.length
        }
        guard !images.isEmpty else { return ([], text) }
        out += ns.substring(from: last)
        return (images, out.trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

struct SessionDetail: Equatable, Sendable {
    let session: Session
    let pendingQuestion: PendingQuestion?
    let pendingPlan: PendingPlan?
    let pendingPr: PendingPr?
    let pendingLeadIn: String?
    let permissionMode: String?
    let autoApprove: Bool
    let todos: [TodoItem]
    let stuck: Stuck?
    /// Context window fill, in percent.
    let contextPct: Int?
    let bgJobs: [BgJob]
    /// GitHub PRs, then issues, the session opened or mentioned; most recent first.
    let links: [String]
    let repo: String?
    /// One entry per turn: consecutive assistant messages are merged.
    let messages: [Message]
    /// Sessions this one launched or linked to.
    let subSessions: [(id: String, label: String)]

    var hasPending: Bool { pendingQuestion != nil || pendingPlan != nil || pendingPr != nil }

    static func == (a: Self, b: Self) -> Bool {
        a.session == b.session && a.pendingQuestion == b.pendingQuestion && a.pendingPlan == b.pendingPlan && a.pendingPr == b.pendingPr
            && a.pendingLeadIn == b.pendingLeadIn && a.permissionMode == b.permissionMode && a.autoApprove == b.autoApprove
            && a.todos == b.todos && a.stuck == b.stuck && a.contextPct == b.contextPct && a.bgJobs == b.bgJobs && a.links == b.links
            && a.messages == b.messages && a.subSessions.map(\.id) == b.subSessions.map(\.id)
    }

    init(_ j: JSON) {
        session = Session(j)
        pendingQuestion = PendingQuestion(j["pendingQuestion"])
        pendingPlan = PendingPlan(j["pendingPlan"])
        pendingPr = PendingPr(j["pendingPr"])
        pendingLeadIn = j["pendingLeadIn"].text
        permissionMode = j["permissionMode"].text
        autoApprove = j["autoApprove"].bool
        todos = j["todos"].array.compactMap { t in
            t["content"].text.map { TodoItem(content: $0, status: t["status"].string ?? "pending", activeForm: t["activeForm"].text) }
        }
        let st = j["stuck"]
        stuck = st.object == nil ? nil : Stuck(tool: st["tool"].string ?? "a tool", count: st["count"].int ?? 0)
        contextPct = j["context"]["pct"].int
        bgJobs = j["bgJobs"].array.enumerated().map { BgJob(index: $0.offset, $0.element) }
        links = (j["prLinks"].array + j["issueLinks"].array).compactMap(\.text)
        repo = j["repo"].text
        messages = Message.turns(j["messages"].array.enumerated().map { Message(index: $0.offset, $0.element) })
        subSessions = j["subSessions"].array.compactMap { s in s["id"].string.map { ($0, s["label"].text ?? "") } }
    }
}

/// One frame of /api/session/stream.
struct LiveSnapshot: Equatable, Sendable {
    var live = true
    var state = "idle"
    var busy = false
    var activity: String?
    var text = ""
    var thinking = ""
    var tool: String?
    var ended = false

    init() {}

    init(_ j: JSON) {
        live = j["live"].isNull ? true : j["live"].bool
        state = j["state"].string ?? "idle"
        busy = j["busy"].bool
        activity = j["activity"].text
        text = j["text"].string ?? ""
        thinking = j["thinking"].string ?? ""
        tool = j["tool"].text
        ended = j["ended"].bool
    }
}

struct ModelGroup: Identifiable, Equatable, Sendable {
    var id: String { label }
    let label: String
    let options: [(id: String, label: String)]

    static func == (a: ModelGroup, b: ModelGroup) -> Bool {
        a.label == b.label && a.options.map(\.id) == b.options.map(\.id)
    }
}

struct Capabilities: Equatable, Sendable {
    var models: [ModelGroup] = []
    var efforts: [String] = []

    init() {}

    init(_ j: JSON) {
        // Options are [id, label] tuples on the wire.
        models = j["models"].array.map { g in
            ModelGroup(label: g["label"].string ?? "", options: g["opts"].array.compactMap { o in
                let pair = o.array
                if pair.count >= 2, let id = pair[0].string { return (id, pair[1].string ?? id) }
                if let id = o["id"].string ?? o.string { return (id, o["label"].string ?? id) }
                return nil
            })
        }
        efforts = j["efforts"].array.compactMap(\.string)
    }

    func modelLabel(_ id: String) -> String {
        for g in models { if let o = g.options.first(where: { $0.id == id }) { return o.id == g.label.lowercased() ? g.label : "\(g.label) \(o.label)" } }
        return id
    }
}

struct Defaults: Equatable, Sendable {
    var model: String?
    var effort: String?
    var mode: String?
    /// Where a session launched without a folder runs.
    var workspace: String?
}

/// A provider hooked can launch (Claude, pi, a pi-based or ACP one…), from /api/sessions.
struct Provider: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let engine: String
    var isClaude: Bool { engine == "claude" }
}

/// Models, thinking levels and modes of a non-Claude provider (/api/provider-options).
struct ProviderOptions: Equatable, Sendable {
    struct Model: Identifiable, Equatable, Sendable { let id: String; let label: String }
    struct Mode: Identifiable, Equatable, Sendable { let id: String; let label: String }
    var models: [Model] = []
    var thinkingLevels: [String] = []
    var modes: [Mode] = []
    var activeModel: String?
    var defaultEffort: String?

    init() {}
    init(_ j: JSON) {
        models = j["models"].array.compactMap { m in
            guard let id = m["alias"].text ?? m["name"].text else { return nil }
            return Model(id: id, label: m["label"].text ?? id)
        }
        thinkingLevels = j["thinkingLevels"].array.compactMap(\.text)
        modes = j["modes"].array.compactMap { m in m["id"].text.map { Mode(id: $0, label: m["label"].text ?? $0) } }
        activeModel = j["activeModel"].text
        defaultEffort = j["defaultEffort"].text
    }
}

enum PermissionMode {
    static let live = ["default", "auto", "plan"]
    static let launch = ["default", "acceptEdits", "auto", "plan", "bypassPermissions", "dontAsk"]

    static func label(_ m: String?) -> String {
        switch m {
        case "default", nil: return "Normal"
        case "acceptEdits": return "Accept edits"
        case "auto": return "Auto"
        case "plan": return "Plan"
        case "bypassPermissions": return "Bypass"
        case "dontAsk": return "Don't ask"
        case let other?: return other
        }
    }
}

extension String {
    /// "claude-opus-4-8" → "opus 4.8".
    var shortModel: String {
        guard hasPrefix("claude-") else { return self }
        let parts = dropFirst(7).split(separator: "-")
        guard let fam = parts.first else { return self }
        let ver = parts.dropFirst().filter { $0.count < 5 }.joined(separator: ".")
        return ver.isEmpty ? String(fam) : "\(fam) \(ver)"
    }
}

/// One machine of a multi-machine hub (`GET /api/hub/nodes`).
struct HubNode: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let status: String

    static func list(_ j: JSON) -> [HubNode] {
        j["nodes"].array.compactMap { n in
            n["id"].text.map { HubNode(id: $0, label: n["label"].text ?? $0, status: n["status"].string ?? "") }
        }
    }

    /// The New session machine picker: Local (nil), then each online machine; empty (no picker) when none is online.
    static func launchMachines(_ nodes: [HubNode]) -> [LaunchMachine] {
        let online = nodes.filter { $0.status == "online" && !$0.id.isEmpty }
        guard !online.isEmpty else { return [] }
        return [LaunchMachine(node: nil, label: "Local")] + online.map { LaunchMachine(node: $0.id, label: $0.label) }
    }
}

/// A choice of the New session machine picker; `node` nil is the service itself.
struct LaunchMachine: Identifiable, Hashable, Sendable {
    let node: String?
    let label: String
    var id: String { node ?? "" }
}
