// The Mac app: a window around the local installer page. It starts the bundled server on a free
// port, shows it, and stops it on quit.
import AppKit
import WebKit

final class App: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1060, height: 780),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    var web: WKWebView!
    let server = Process()
    let input = Pipe() // held open: the server stops itself when it closes, even if this app crashes
    var base: URL?
    var quitting = false

    func applicationDidFinishLaunching(_ note: Notification) {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "attention")
        web = WKWebView(frame: window.contentLayoutRect, configuration: config)
        web.uiDelegate = self
        web.navigationDelegate = self
        window.title = "Swonal Installer"
        window.contentView = web
        window.contentMinSize = NSSize(width: 560, height: 480)
        window.center()
        window.setFrameAutosaveName("main")
        window.isReleasedWhenClosed = false
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        startServer()
    }

    func startServer() {
        let res = Bundle.main.resourceURL!
        server.executableURL = res.appendingPathComponent("parts/node/bin/node")
        server.arguments = [res.appendingPathComponent("app/dist/server.cjs").path]
        var env = ProcessInfo.processInfo.environment
        env["PORT"] = "0"
        env["SWONAL_APP"] = "1"
        env["SWONAL_PARTS_DIR"] = res.appendingPathComponent("parts").path
        server.environment = env
        server.standardInput = input
        let out = Pipe()
        server.standardOutput = out
        server.standardError = out
        var text = ""
        out.fileHandleForReading.readabilityHandler = { h in
            let data = h.availableData
            if data.isEmpty { h.readabilityHandler = nil; return }
            DispatchQueue.main.async {
                text = String((text + String(decoding: data, as: UTF8.self)).suffix(4000))
                guard self.base == nil, let r = text.range(of: #"http://localhost:\d+"#, options: .regularExpression) else { return }
                self.base = URL(string: String(text[r]))
                self.web.load(URLRequest(url: self.base!))
            }
        }
        server.terminationHandler = { _ in
            DispatchQueue.main.async {
                if self.quitting { NSApp.reply(toApplicationShouldTerminate: true) } else { self.fail(text) }
            }
        }
        do { try server.run() } catch { fail(error.localizedDescription) }
    }

    func fail(_ detail: String) {
        let a = NSAlert()
        a.messageText = "The installer stopped unexpectedly"
        a.informativeText = "Your progress is saved. Open the app again to continue.\n\n" + String(detail.suffix(600))
        a.runModal()
        exit(1)
    }

    // Quitting stops whatever is running, so ask first.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard server.isRunning else { return .terminateNow }
        web.evaluateJavaScript("typeof state === 'object' && state ? (state.activePhase || '') : ''") { value, _ in
            let step = value as? String ?? ""
            if !step.isEmpty {
                let a = NSAlert()
                a.messageText = step == "flash" ? "The Tonal is being written to" : "A step is still running"
                a.informativeText = step == "flash"
                    ? "Quitting now can leave the boot image incomplete. You would have to flash again before using the Tonal."
                    : "Quitting stops it. You can run it again later."
                a.addButton(withTitle: "Keep Running")
                a.addButton(withTitle: "Quit Anyway")
                if a.runModal() == .alertFirstButtonReturn { NSApp.reply(toApplicationShouldTerminate: false); return }
            }
            self.quitting = true
            self.server.terminate()
        }
        return .terminateLater
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        NSApp.dockTile.badgeLabel = (message.body as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    // The window only ever shows the installer.
    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        decisionHandler(url?.host == base?.host && url?.port == base?.port ? .allow : .cancel)
    }
    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage text: String, initiatedByFrame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = text
        a.addButton(withTitle: "Cancel")
        a.addButton(withTitle: "Stop")
        completionHandler(a.runModal() == .alertSecondButtonReturn)
    }
}

func menu() -> NSMenu {
    let bar = NSMenu()
    func add(_ title: String, _ items: [(String, Selector, String)]) {
        let m = NSMenu(title: title)
        items.forEach { m.addItem(withTitle: $0.0, action: $0.1, keyEquivalent: $0.2) }
        let i = NSMenuItem()
        i.submenu = m
        bar.addItem(i)
    }
    add("Swonal Installer", [("About Swonal Installer", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
                             ("Hide", #selector(NSApplication.hide(_:)), "h"), ("Quit Swonal Installer", #selector(NSApplication.terminate(_:)), "q")])
    add("Edit", [("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
                 ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])
    add("Window", [("Close", #selector(NSWindow.performClose(_:)), "w"), ("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")])
    return bar
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.mainMenu = menu()
app.run()
