import AppKit
import WebKit

// Run the bundled server, never an executable from the user's data directory.
@MainActor
final class NexoApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    let service = Process()
    let output = Pipe()
    let fm = FileManager.default
    let test = CommandLine.arguments.contains("--nexo-smoke")
    lazy var home = test ? fm.temporaryDirectory.appendingPathComponent(UUID().uuidString) : fm.homeDirectoryForCurrentUser
    lazy var data = home.appendingPathComponent("Library/Application Support/Nexo/daily")
    lazy var port = test ? Int.random(in: 49152...64500) : 15773
    lazy var origin = "http://127.0.0.1:\(port)"
    var window: NSWindow!
    var web: WKWebView!
    var closing = false
    var ready = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        if !test && !portAvailable() {
            fail("请先在 Dock 中退出已打开的 Nexo（⌘Q），再打开新版。新旧版本共用同一个数据目录和本地端口 15773。")
            return
        }
        makeWindow()
        do {
            let root = Bundle.main.resourceURL!.appendingPathComponent("runtime")
            let work = data.appendingPathComponent("start")
            try fm.createDirectory(at: work, withIntermediateDirectories: true)
            service.currentDirectoryURL = work
            let bin = root.appendingPathComponent("bin")
            service.executableURL = bin.appendingPathComponent("node")
            service.arguments = [root.appendingPathComponent("server/bin.mjs").path, "--no-browser",
                                 "--base-dir", data.path, "--host", "127.0.0.1", "--port", String(port)]
            var env = ProcessInfo.processInfo.environment.filter { key, _ in
                !key.hasPrefix("T3CODE_") && !key.hasPrefix("VITE_") && !key.hasPrefix("NODE_")
            }
            var paths = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
            if test {
                env = ["HOME":home.path, "LANG":"en_US.UTF-8", "TMPDIR":home.path]
            } else {
                let nvm = home.appendingPathComponent(".nvm/versions/node")
                let versions = (try? fm.contentsOfDirectory(atPath: nvm.path)) ?? []
                let userBins = versions.filter { $0.hasPrefix("v") }.sorted {
                    $0.compare($1, options: .numeric) == .orderedDescending
                }.map { nvm.appendingPathComponent($0 + "/bin").path }
                paths = [home.path + "/.local/bin", home.path + "/.npm-global/bin",
                         "/opt/homebrew/bin", "/usr/local/bin"] + userBins + paths
            }
            env["PATH"] = ([bin.path] + paths).joined(separator: ":")
            env["T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD"] = "0"
            env["T3CODE_TELEMETRY_ENABLED"] = "false"
            env["T3CODE_LAN"] = "0"
            env["T3CODE_TAILSCALE_SERVE"] = "0"
            env["T3CODE_CODEX_PROBE_TIMEOUT_MS"] = "60000"
            service.environment = env
            service.standardInput = FileHandle.nullDevice
            service.standardOutput = output
            service.standardError = FileHandle.nullDevice
            service.terminationHandler = { [weak self] child in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.closing { NSApp.reply(toApplicationShouldTerminate: true) }
                    else { self.fail("本地服务已结束（\(child.terminationStatus)）。如果已打开旧版 Nexo，请先退出旧版再启动，两个版本不能同时使用同一个数据目录。") }
                }
            }
            try service.run()
            let stream = output.fileHandleForReading
            DispatchQueue.global(qos: .userInitiated).async {
                var buffer = Data()
                while true {
                    let bytes = stream.availableData
                    if bytes.isEmpty { break }
                    buffer.append(bytes)
                    while let i = buffer.firstIndex(of: 10) {
                        let line = String(decoding: buffer[..<i], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                        buffer.removeSubrange(...i)
                        if line.hasPrefix("pairingUrl: ") {
                            DispatchQueue.main.async { self.openPairing(line) }
                        }
                    }
                    if buffer.count > 1048576 { buffer.removeAll() }
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + (test ? 40 : 70)) {
                if !self.ready || self.test { self.fail("本地服务启动超时。请确认 15773 端口没有被旧版 Nexo 占用。") }
            }
        } catch { fail(error.localizedDescription) }
    }

    // Do not let two versions initialize the same profile concurrently.
    private func portAvailable() -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let length = socklen_t(addr.sin_len)
        return withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, length) == 0
            }
        }
    }

    private func makeWindow() {
        let main = NSMenu()
        let appMenu = NSMenu()
        main.addItem(withTitle: "Nexo", action: nil, keyEquivalent: "").submenu = appMenu
        appMenu.addItem(withTitle: "关于 Nexo", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Nexo", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 Nexo", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title: "编辑")
        main.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
        for (title, selector, key) in [("撤销","undo:","z"),("重做","redo:","Z"),("剪切","cut:","x"),("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle: title, action: Selector(selector), keyEquivalent: key)
        }
        let win = NSMenu(title: "窗口")
        main.addItem(withTitle: "窗口", action: nil, keyEquivalent: "").submenu = win
        win.addItem(withTitle: "显示 Nexo", action: #selector(showWindow), keyEquivalent: "0").target = self
        win.addItem(withTitle: "刷新", action: #selector(refresh), keyEquivalent: "r").target = self
        win.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.mainMenu = main
        let cfg = WKWebViewConfiguration()
        if test { cfg.websiteDataStore = .nonPersistent() }
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1220, height: 800),
                          styleMask: [.titled, .resizable, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = "Nexo"
        window.minSize = NSSize(width: 720, height: 480)
        window.contentView = web
        window.center()
        if !test {
            window.setFrameAutosaveName("NexoWorkspace")
            web.loadHTMLString("<body style='background:#101c37;color:white;display:grid;place-items:center;font:500 17px system-ui'>正在启动 Nexo…</body>", baseURL: nil)
            showWindow()
        }
    }

    @objc func showWindow() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
    @objc func refresh() { if ready { web.reload() } }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if window != nil { showWindow() }
        return true
    }

    // The one-use URL stays in this process and its own WebKit view.
    private func openPairing(_ line: String) {
        guard !ready, !closing, service.isRunning else { return }
        let urlString = String(line.dropFirst("pairingUrl: ".count))
        guard urlString.hasPrefix(origin + "/pair#"), let url = URL(string: urlString) else { return }
        ready = true
        web.load(URLRequest(url: url))
        if test { probe() }
    }

    private func local(_ url: URL) -> Bool {
        url.scheme == "http" && url.host == "127.0.0.1" && url.port == port
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.targetFrame?.isMainFrame == false || url.absoluteString == "about:blank" || local(url) {
            decisionHandler(.allow)
        } else {
            if !test && action.navigationType == .linkActivated && ["http","https","mailto"].contains(url.scheme ?? "") {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, local(url) { webView.load(action.request) }
        return nil
    }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { if !closing { webView.reload() } }

    private func probe() {
        guard !closing else { return }
        // Only the disposable test profile is probed. Do not log URLs, screen text or tokens.
        web.evaluateJavaScript("""
          location.pathname !== '/pair' && !document.querySelector('#boot-shell') &&
          !!document.querySelector('#root button, #root textarea, #root [contenteditable=true]') &&
          document.title.includes('Nexo') && document.querySelectorAll('#root button').length >= 2 &&
          /Welcome|欢迎|Codex|Claude/i.test(document.body.innerText) &&
          !/Something went wrong|failed to load|发生错误/i.test(document.body.innerText)
        """) { result, _ in
            if result as? Bool == true {
                print("Nexo smoke: isolated WebKit workspace rendered")
                NSApp.terminate(nil)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.75) { self.probe() }
            }
        }
    }
    private func fail(_ reason: String) {
        guard !closing else { return }
        if test { print("Nexo smoke failed: " + reason) }
        else {
            let alert = NSAlert()
            alert.messageText = "Nexo 无法保持运行"
            alert.informativeText = reason
            alert.addButton(withTitle: "关闭")
            alert.runModal()
        }
        NSApp.terminate(nil)
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        closing = true
        guard service.isRunning else { return .terminateNow }
        service.terminate()
        return .terminateLater
    }
    func applicationWillTerminate(_ notification: Notification) {
        if test { try? fm.removeItem(at: home) }
    }
}

umask(0o077)
let app = NSApplication.shared
let delegate = NexoApp()
app.delegate = delegate
app.setActivationPolicy(delegate.test ? .accessory : .regular)
app.run()
