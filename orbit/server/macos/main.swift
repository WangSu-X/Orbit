import AppKit
import Darwin
import SQLite3

final class HostApp: NSObject, NSApplicationDelegate {
    private let preferences = UserDefaults.standard
    private let support = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/Orbit Host", isDirectory: true)
    private lazy var dataDirectory = support.appendingPathComponent("data", isDirectory: true)
    private lazy var window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 650, height: 526),
        styleMask: [.titled, .closable, .miniaturizable, .resizable],
        backing: .buffered, defer: false
    )
    private let interface = NSPopUpButton()
    private let port = NSTextField(string: "")
    private let workspace = NSTextField(string: "")
    private let sessionDirectories = NSPopUpButton()
    private var sessionRoots: [String] = []
    private let codex = NSTextField(string: "")
    private let fullAccessAgent = NSPopUpButton()
    private let initialPassword = NSSecureTextField()
    private let status = NSTextField(labelWithString: "未启动")
    private let address = NSTextField(string: "")
    private let fingerprint = NSTextField(string: "")
    private let logs = NSTextView()
    private var host: Process?
    private var output: Pipe?
    private var pendingOutput = Data()
    private var isQuitting = false
    private var isStopping = false

    private lazy var start = NSButton(title: "启动 Host", target: self, action: #selector(startHost))
    private lazy var stop = NSButton(title: "停止", target: self, action: #selector(stopHost))
    private lazy var chooseWorkspace = NSButton(title: "选择…", target: self, action: #selector(pickWorkspace))
    private lazy var addSessionRoot = NSButton(title: "添加…", target: self, action: #selector(pickSessionRoots))
    private lazy var removeSessionRoot = NSButton(title: "移除", target: self, action: #selector(removeSelectedSessionRoot))
    private lazy var chooseCodex = NSButton(title: "选择…", target: self, action: #selector(pickCodex))
    private lazy var copyAddress = NSButton(title: "复制", target: self, action: #selector(copyHostAddress))
    private lazy var copyFingerprint = NSButton(title: "复制", target: self, action: #selector(copyHostFingerprint))

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let app = NSMenuItem()
        app.submenu = NSMenu()
        app.submenu?.addItem(withTitle: "退出 Orbit Host", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(app)
        let edit = NSMenuItem()
        edit.submenu = NSMenu(title: "编辑")
        for (title, selector, key) in [("剪切", "cut:", "x"), ("复制", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            edit.submenu?.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        menu.addItem(edit)
        NSApp.mainMenu = menu
        window.title = "Orbit Host"
        window.minSize = NSSize(width: 560, height: 499)
        window.isReleasedWhenClosed = false
        port.stringValue = preferences.string(forKey: "port") ?? "8787"
        workspace.stringValue = preferences.string(forKey: "workspace") ?? support.appendingPathComponent("workspace").path
        sessionRoots = preferences.stringArray(forKey: "sessionRoots") ?? []
        updateSessionRoots()
        codex.stringValue = preferences.string(forKey: "codex") ?? findCodex()
        initialPassword.placeholderString = "首次启动默认 123456"
        fullAccessAgent.toolTip = "指定 Agent 可使用当前 Mac 用户的文件和网络权限执行命令。"
        refreshAgents()
        refreshInterfaces()
        configureReadout(address, placeholder: "启动后显示")
        configureReadout(fingerprint, placeholder: "局域网模式启动后显示")

        let title = NSTextField(labelWithString: "Orbit Host")
        title.font = .systemFont(ofSize: 25, weight: .semibold)
        status.textColor = .secondaryLabelColor
        let header = NSStackView(views: [title, status])
        header.distribution = .equalSpacing
        let actions = NSStackView(views: [start, stop, NSView()])
        let divider = NSBox()
        divider.boxType = .separator
        start.keyEquivalent = "\r"
        let content = NSStackView(views: [
            header,
            row("监听地址", interface),
            row("端口", port),
            row("工作目录", workspace, chooseWorkspace),
            row("额外工作目录", sessionDirectories, NSStackView(views: [addSessionRoot, removeSessionRoot])),
            row("Codex CLI", codex, chooseCodex),
            row("完整权限 Agent", fullAccessAgent),
            row("初始密码", initialPassword),
            actions,
            divider,
            row("连接地址", address, copyAddress),
            row("证书指纹", fingerprint, copyFingerprint),
            makeLogView(),
        ])
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 9
        content.translatesAutoresizingMaskIntoConstraints = false
        guard let root = window.contentView else { return }
        root.addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
            content.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -20),
            content.topAnchor.constraint(equalTo: root.topAnchor, constant: 18),
            content.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -18),
        ])
        for item in content.arrangedSubviews {
            item.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        }
        updateButtons()
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        if host == nil, interface.numberOfItems > 0 {
            refreshInterfaces()
            refreshAgents()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard host != nil else { return .terminateNow }
        isQuitting = true
        stopHost()
        return .terminateLater
    }

    private func row(_ name: String, _ field: NSView, _ trailing: NSView? = nil) -> NSStackView {
        let label = NSTextField(labelWithString: name)
        label.widthAnchor.constraint(equalToConstant: 92).isActive = true
        label.setContentCompressionResistancePriority(.required, for: .horizontal)
        field.setAccessibilityLabel(name)
        let stack = NSStackView(views: [label, field])
        if let trailing = trailing {
            trailing.setContentCompressionResistancePriority(.required, for: .horizontal)
            stack.addArrangedSubview(trailing)
        }
        stack.alignment = .centerY
        stack.spacing = 8
        return stack
    }

    private func makeLogView() -> NSScrollView {
        let scroll = NSScrollView()
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        logs.isEditable = false
        logs.isRichText = false
        logs.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        logs.isVerticallyResizable = true
        logs.autoresizingMask = [.width]
        logs.textContainer?.widthTracksTextView = true
        logs.textContainerInset = NSSize(width: 7, height: 6)
        logs.setAccessibilityLabel("运行日志")
        scroll.documentView = logs
        scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 96).isActive = true
        return scroll
    }

    private func configureReadout(_ field: NSTextField, placeholder: String) {
        field.isEditable = false
        field.isSelectable = true
        field.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        field.placeholderString = placeholder
    }

    private func refreshInterfaces() {
        let selected = interface.titleOfSelectedItem ?? preferences.string(forKey: "bind")
        interface.removeAllItems()
        interface.addItems(withTitles: privateAddresses() + ["127.0.0.1"])
        if let selected = selected, interface.itemTitles.contains(selected) {
            interface.selectItem(withTitle: selected)
        }
    }

    private func refreshAgents() {
        let selected = fullAccessAgent.selectedItem?.representedObject as? String
            ?? preferences.string(forKey: "fullAccessAgentId")
        fullAccessAgent.removeAllItems()
        fullAccessAgent.addItem(withTitle: "关闭")
        fullAccessAgent.lastItem?.representedObject = ""

        let databasePath = dataDirectory.appendingPathComponent("orbit.sqlite").path
        var db: OpaquePointer?
        let opened = sqlite3_open_v2(databasePath, &db, SQLITE_OPEN_READONLY, nil)
        defer { sqlite3_close(db) }
        guard opened == SQLITE_OK else {
            NSLog("Could not read Orbit agents at %@: %d", databasePath, opened)
            return
        }
        var query: OpaquePointer?
        let sql = "SELECT id, name FROM agents WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE, id"
        let prepared = sqlite3_prepare_v2(db, sql, -1, &query, nil)
        guard prepared == SQLITE_OK else {
            NSLog("Could not query Orbit agents: %s", sqlite3_errmsg(db))
            return
        }
        defer { sqlite3_finalize(query) }
        while sqlite3_step(query) == SQLITE_ROW {
            let id = String(cString: sqlite3_column_text(query, 0))
            let name = String(cString: sqlite3_column_text(query, 1))
            fullAccessAgent.addItem(withTitle: "\(name) (\(id.prefix(8)))")
            fullAccessAgent.lastItem?.representedObject = id
            if selected == id { fullAccessAgent.select(fullAccessAgent.lastItem) }
        }
        NSLog("Loaded %ld Orbit agents for full-access selection", fullAccessAgent.numberOfItems - 1)
    }

    private func findCodex() -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let path = ProcessInfo.processInfo.environment["PATH"] ?? ""
        let fromPath = path.split(separator: ":").map { String($0) + "/codex" }
        let known = [
            home.appendingPathComponent(".local/bin/codex").path,
            "/opt/homebrew/bin/codex", "/usr/local/bin/codex",
            "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        ]
        return (fromPath + known).first(where: FileManager.default.isExecutableFile(atPath:)) ?? ""
    }

    @objc private func pickWorkspace() { pickPath(for: workspace, directories: true) }
    @objc private func pickCodex() { pickPath(for: codex, directories: false) }
    @objc private func copyHostAddress() { copy(address.stringValue) }
    @objc private func copyHostFingerprint() { copy(fingerprint.stringValue) }

    @objc private func pickSessionRoots() {
        let panel = NSOpenPanel()
        panel.message = "拥有 Host 密码的客户端可继续这些目录及其子目录中的已有 Codex 会话。"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = true
        guard panel.runModal() == .OK else { return }
        for url in panel.urls {
            let path = url.resolvingSymlinksInPath().path
            if !sessionRoots.contains(path) { sessionRoots.append(path) }
        }
        updateSessionRoots()
    }

    @objc private func removeSelectedSessionRoot() {
        let index = sessionDirectories.indexOfSelectedItem
        guard sessionRoots.indices.contains(index) else { return }
        sessionRoots.remove(at: index)
        updateSessionRoots()
    }

    private func updateSessionRoots() {
        preferences.set(sessionRoots, forKey: "sessionRoots")
        sessionDirectories.removeAllItems()
        sessionDirectories.addItems(withTitles: sessionRoots.isEmpty ? ["未添加"] : sessionRoots)
        updateButtons()
    }

    private func pickPath(for field: NSTextField, directories: Bool) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = directories
        panel.canChooseFiles = !directories
        if panel.runModal() == .OK, let url = panel.url { field.stringValue = url.path }
    }

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    @objc private func startHost() {
        guard host == nil else { return }
        guard let bind = interface.titleOfSelectedItem, let number = UInt16(port.stringValue), number > 0 else {
            status.stringValue = "请输入有效的端口"
            return
        }
        let files = FileManager.default
        let command = (codex.stringValue as NSString).expandingTildeInPath
        guard files.isExecutableFile(atPath: command) else {
            status.stringValue = "请选择已安装的 Codex CLI"
            return
        }
        guard !workspace.stringValue.isEmpty, let resources = Bundle.main.resourceURL else {
            status.stringValue = "请选择工作目录"
            return
        }
        let workPath = (workspace.stringValue as NSString).expandingTildeInPath
        let work = URL(fileURLWithPath: workPath, isDirectory: true)
        let data = dataDirectory
        do {
            try files.createDirectory(at: data, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            if work.path == support.appendingPathComponent("workspace").path {
                try files.createDirectory(at: work, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            }
        } catch {
            status.stringValue = error.localizedDescription
            return
        }
        var isDirectory: ObjCBool = false
        guard files.fileExists(atPath: work.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            status.stringValue = "请选择存在的工作目录"
            return
        }
        guard let roots = try? JSONEncoder().encode(sessionRoots) else {
            status.stringValue = "无法读取额外工作目录"
            return
        }
        let process = Process()
        process.executableURL = resources.appendingPathComponent("node")
        process.arguments = [resources.appendingPathComponent("server/dist/index.js").path]
        process.currentDirectoryURL = work
        var environment = ProcessInfo.processInfo.environment
        for key in ["ORBIT_TLS_CERT", "ORBIT_TLS_KEY", "ORBIT_CODEX_SOCKET"] { environment.removeValue(forKey: key) }
        let inheritedPath = environment["PATH"] ?? ""
        environment["PATH"] = "\(URL(fileURLWithPath: command).deletingLastPathComponent().path):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\(inheritedPath)"
        environment["ORBIT_BIND_ADDRESS"] = bind
        environment["ORBIT_PORT"] = String(number)
        environment["ORBIT_LAN"] = bind == "127.0.0.1" ? "0" : "1"
        environment["ORBIT_CODEX"] = command
        environment["ORBIT_WORKSPACE_ROOT"] = work.path
        environment["ORBIT_CODEX_SESSION_ROOTS"] = String(decoding: roots, as: UTF8.self)
        let selectedAgent = fullAccessAgent.selectedItem?.representedObject as? String
        environment["ORBIT_FULL_ACCESS_AGENT_ID"] = selectedAgent == "" ? nil : selectedAgent
        environment["ORBIT_DATA_DIR"] = data.path
        environment["ORBIT_PASSWORD"] = initialPassword.stringValue.isEmpty ? "123456" : initialPassword.stringValue
        process.environment = environment

        logs.string = ""
        address.stringValue = ""
        fingerprint.stringValue = ""
        pendingOutput.removeAll()
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { self?.consume(bytes) }
        }
        process.terminationHandler = { [weak self] ended in
            DispatchQueue.main.async { self?.hostDidExit(ended) }
        }
        do {
            try process.run()
            try? pipe.fileHandleForWriting.close()
            host = process
            output = pipe
            initialPassword.stringValue = ""
            preferences.set(work.path, forKey: "workspace")
            preferences.set(command, forKey: "codex")
            preferences.set(String(number), forKey: "port")
            preferences.set(bind, forKey: "bind")
            preferences.set(environment["ORBIT_FULL_ACCESS_AGENT_ID"], forKey: "fullAccessAgentId")
            status.stringValue = "启动中"
            updateButtons()
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            status.stringValue = error.localizedDescription
        }
    }

    private func consume(_ bytes: Data) {
        pendingOutput.append(bytes)
        while let newline = pendingOutput.firstIndex(of: 10) {
            let line = String(decoding: pendingOutput[..<newline], as: UTF8.self)
            pendingOutput.removeSubrange(...newline)
            appendLog(line)
        }
        if bytes.isEmpty, !pendingOutput.isEmpty {
            appendLog(String(decoding: pendingOutput, as: UTF8.self))
            pendingOutput.removeAll()
        }
    }

    private func appendLog(_ line: String) {
        logs.string = String((logs.string + line + "\n").suffix(16_000))
        logs.scrollToEndOfDocument(nil)
        let addressPrefix = "Orbit Host listening on "
        let fingerprintPrefix = "SHA-256 指纹: "
        if host != nil, !isStopping, line.hasPrefix(addressPrefix) {
            address.stringValue = String(line.dropFirst(addressPrefix.count))
            status.stringValue = "运行中"
        } else if host != nil, !isStopping, line.hasPrefix(fingerprintPrefix) {
            fingerprint.stringValue = String(line.dropFirst(fingerprintPrefix.count))
        }
        updateButtons()
    }

    @objc private func stopHost() {
        guard let process = host, !isStopping else { return }
        isStopping = true
        status.stringValue = "停止中"
        updateButtons()
        if process.isRunning { process.terminate() }
    }

    private func hostDidExit(_ process: Process) {
        output = nil
        host = nil
        status.stringValue = isStopping || process.terminationStatus == 0 ? "已停止" : "Host 已退出，请查看日志"
        isStopping = false
        address.stringValue = ""
        fingerprint.stringValue = ""
        refreshAgents()
        updateButtons()
        if isQuitting { NSApp.reply(toApplicationShouldTerminate: true) }
    }

    private func updateButtons() {
        start.isEnabled = host == nil
        stop.isEnabled = host != nil && !isStopping
        for control in [interface, port, workspace, codex, initialPassword, chooseWorkspace, chooseCodex, addSessionRoot] as [NSControl] {
            control.isEnabled = host == nil
        }
        sessionDirectories.isEnabled = host == nil && !sessionRoots.isEmpty
        fullAccessAgent.isEnabled = host == nil && fullAccessAgent.numberOfItems > 1
        removeSessionRoot.isEnabled = sessionDirectories.isEnabled
        copyAddress.isEnabled = !address.stringValue.isEmpty
        copyFingerprint.isEnabled = !fingerprint.stringValue.isEmpty
    }
}

func privateAddresses() -> [String] {
    var interfaces: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&interfaces) == 0, let first = interfaces else { return [] }
    defer { freeifaddrs(first) }
    var addresses: [(name: String, ip: String)] = []
    var current: UnsafeMutablePointer<ifaddrs>? = first
    while let entry = current {
        let item = entry.pointee
        current = item.ifa_next
        guard item.ifa_flags & UInt32(IFF_UP) != 0,
              let socketAddress = item.ifa_addr, socketAddress.pointee.sa_family == UInt8(AF_INET) else { continue }
        var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        guard getnameinfo(socketAddress, socklen_t(socketAddress.pointee.sa_len), &buffer, socklen_t(buffer.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
        let ip = String(cString: buffer)
        let octets = ip.split(separator: ".").compactMap { UInt8($0) }
        guard octets.count == 4,
              octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1]))
                  || (octets[0] == 192 && octets[1] == 168) else { continue }
        addresses.append((String(cString: item.ifa_name), ip))
    }
    var seen = Set<String>()
    return addresses.sorted { $0.name < $1.name }.map(\.ip).filter { seen.insert($0).inserted }
}

let app = NSApplication.shared
let delegate = HostApp()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
