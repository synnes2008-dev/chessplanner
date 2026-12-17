import SwiftUI
import WebKit
import Network
import UIKit

// MARK: - Erlaubte Hosts

enum Hosts {
    static func isChess(_ host: String) -> Bool {
        host == "chess.com" || host.hasSuffix(".chess.com")
    }

    /// Nur für Hauptframe-Navigationen: Anmelde-Anbieter, die chess.com für „Mit Google/Apple/Facebook anmelden“ nutzt.
    private static let loginSuffixes = ["google.com", "apple.com", "facebook.com", "hcaptcha.com", "cloudflare.com"]
    static func isLoginProvider(_ host: String) -> Bool {
        loginSuffixes.contains { host == $0 || host.hasSuffix("." + $0) }
    }
}

// MARK: - UCI-Filter (Seite -> Engine)

/// Die chess.com-Seite (inkl. ihrer Drittanbieter-Scripte) darf der Engine nur harmlose UCI-Befehle schicken.
enum UCIFilter {
    static func allowed(_ raw: String) -> Bool {
        let c = raw.trimmingCharacters(in: .whitespaces)
        guard c.count < 200,
              c.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == " " || $0 == "/" || $0 == "-") })
        else { return false }
        if ["uci", "isready", "ucinewgame", "stop"].contains(c) { return true }
        if c.hasPrefix("position fen ") { return true }
        if c == "go" || c.hasPrefix("go ") { return true }
        if c.hasPrefix("setoption name MultiPV value "), let n = Int(c.dropFirst("setoption name MultiPV value ".count)) {
            return (1...10).contains(n)
        }
        return false
    }
}

// MARK: - Hilfen

@MainActor
func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    var top = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController ?? scene?.windows.first?.rootViewController
    while let presented = top?.presentedViewController { top = presented }
    return top
}

func jsLiteral(_ value: String) -> String {
    guard let data = try? JSONEncoder().encode(value), let s = String(data: data, encoding: .utf8) else { return "\"\"" }
    return s
}

@MainActor
final class ScriptHandler: NSObject, WKScriptMessageHandler {
    private let onMessage: (WKScriptMessage) -> Void
    init(_ onMessage: @escaping (WKScriptMessage) -> Void) { self.onMessage = onMessage }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        onMessage(message)
    }
}

enum AppError: LocalizedError {
    case missingAssets
    case serverFailed
    var errorDescription: String? {
        switch self {
        case .missingAssets: return "Lokale App-Dateien fehlen (Resources/Engine, planner.user.js)."
        case .serverFailed: return "Der lokale Engine-Server konnte nicht gestartet werden."
        }
    }
}

// MARK: - SwiftUI

struct ContentView: View {
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let web = model.chessView {
                WebViewContainer(webView: web)
            } else {
                VStack(spacing: 12) {
                    ProgressView()
                    Text(model.status).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.horizontal)
                }
            }
            // Der Engine-WebView muss im Fenster hängen (unsichtbar, 1×1), sonst drosselt iOS ihn.
            if let engine = model.engineView {
                WebViewContainer(webView: engine)
                    .frame(width: 1, height: 1)
                    .opacity(0.01)
                    .allowsHitTesting(false)
            }
        }
        .task { await model.start() }
        .onChange(of: scenePhase) { phase in
            if phase == .active { model.resume() }
        }
    }
}

struct WebViewContainer: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

// MARK: - Modell: chess.com-WebView + Engine-WebView + Brücke

@MainActor
final class AppModel: ObservableObject {
    @Published var chessView: WKWebView?
    @Published var engineView: WKWebView?
    @Published var status = "Lokalen Engine-Server starten …"

    private var started = false
    private var server: LocalAssetServer?
    private var hostReady = false
    private var pendingCommands: [String] = []
    private var lineBuffer: [String] = []
    private var flushScheduled = false
    private let browser = BrowserDelegate()
    private let engineDelegate = EngineNavigationDelegate()

    // MARK: Start

    func start() async {
        guard !started else { return }
        started = true
        do {
            let port = try await startServer()
            makeEngineView(port: port)
            try makeChessView()
        } catch {
            status = "Startfehler: \(error.localizedDescription)"
        }
    }

    /// Beim Zurückkehren in den Vordergrund: Server prüfen (iOS beendet Listener im Hintergrund gern).
    func resume() {
        guard started, chessView != nil else { return }
        if server?.isAlive != true { Task { await restartEngine() } }
    }

    private func startServer() async throws -> UInt16 {
        let s = try LocalAssetServer()
        let port = try await s.start()
        server?.stop()
        server = s
        return port
    }

    // MARK: Engine-WebView (eigene, first-party Seite – kein chess.com-CSP, kein Mixed Content)

    private func makeEngineView(port: UInt16) {
        hostReady = false
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let controller = WKUserContentController()
        controller.add(ScriptHandler { [weak self] message in self?.handleHostMessage(message) }, name: "zpHost")
        config.userContentController = controller
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: config)
        view.isOpaque = false
        view.navigationDelegate = engineDelegate
        engineDelegate.onTerminate = { [weak self] in Task { @MainActor in await self?.restartEngine() } }
        engineView = view
        view.load(URLRequest(url: URL(string: "http://127.0.0.1:\(port)/engine/host.html")!))
    }

    private func restartEngine() async {
        do {
            let port = try await startServer()
            makeEngineView(port: port)
            callPage("window.__zpEngine&&window.__zpEngine.restart()")
        } catch {
            callPage("window.__zpEngine&&window.__zpEngine.error(\(jsLiteral("Engine-Neustart fehlgeschlagen: \(error.localizedDescription)")))")
        }
    }

    // Engine-WebView -> App
    private func handleHostMessage(_ message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["t"] as? String else { return }
        switch type {
        case "ready":
            hostReady = true
            let queued = pendingCommands
            pendingCommands.removeAll()
            queued.forEach(sendToEngine)
        case "line":
            guard let line = body["l"] as? String else { return }
            lineBuffer.append(line)
            if line == "uciok" || line == "readyok" || line.hasPrefix("bestmove") || lineBuffer.count >= 60 {
                flushLines()
            } else if !flushScheduled {
                flushScheduled = true
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 30_000_000)
                    self?.flushLines()
                }
            }
        case "error":
            flushLines()
            let text = (body["m"] as? String) ?? "Unbekannter Engine-Fehler"
            callPage("window.__zpEngine&&window.__zpEngine.error(\(jsLiteral(text)))")
        default:
            break
        }
    }

    private func flushLines() {
        flushScheduled = false
        guard !lineBuffer.isEmpty else { return }
        let batch = lineBuffer
        lineBuffer.removeAll()
        guard let data = try? JSONEncoder().encode(batch), let json = String(data: data, encoding: .utf8) else { return }
        callPage("window.__zpEngine&&window.__zpEngine.lines(\(json))")
    }

    private func sendToEngine(_ command: String) {
        engineView?.evaluateJavaScript("window.zpCmd&&window.zpCmd(\(jsLiteral(command)))", completionHandler: nil)
    }

    private func callPage(_ js: String) {
        chessView?.evaluateJavaScript(js, completionHandler: nil)
    }

    // chess.com-Seite -> Engine
    private func handleEngineCommand(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              Hosts.isChess(message.frameInfo.securityOrigin.host.lowercased()),
              let command = message.body as? String,
              UCIFilter.allowed(command) else { return }
        if hostReady {
            sendToEngine(command)
        } else {
            if command == "uci" { pendingCommands.removeAll() }
            if pendingCommands.count < 50 { pendingCommands.append(command) }
        }
    }

    // MARK: chess.com-WebView

    private func makeChessView() throws {
        let bundle = Bundle.main
        guard let chessURL = bundle.url(forResource: "chess", withExtension: "js", subdirectory: "Resources/Engine"),
              let plannerURL = bundle.url(forResource: "planner.user", withExtension: "js", subdirectory: "Resources") else {
            throw AppError.missingAssets
        }
        let chess = try String(contentsOf: chessURL, encoding: .utf8)
        let planner = try String(contentsOf: plannerURL, encoding: .utf8)

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // Wie bei anderen In-App-Browsern: Als Safari-kompatibel auftreten, damit Anmeldeseiten (z. B. Google) den WebView nicht pauschal ablehnen.
        config.applicationNameForUserAgent = "Version/18.0 Safari/604.1"

        let controller = WKUserContentController()
        controller.addUserScript(WKUserScript(source: chess, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.addUserScript(WKUserScript(source: planner, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        controller.add(ScriptHandler { [weak self] message in self?.handleEngineCommand(message) }, name: "zpEngine")
        config.userContentController = controller

        let view = WKWebView(frame: .zero, configuration: config)
        view.allowsBackForwardNavigationGestures = true
        view.navigationDelegate = browser
        view.uiDelegate = browser
        chessView = view
        status = "Chess.com wird geladen …"
        view.load(URLRequest(url: URL(string: "https://www.chess.com/")!))
    }
}

// MARK: - Navigation / Dialoge für chess.com

@MainActor
final class BrowserDelegate: NSObject, WKNavigationDelegate, WKUIDelegate {

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        // Unterframes (Captcha, Anmelde-Widgets, Anzeigen) nicht einschränken – nur die Hauptseite.
        if navigationAction.targetFrame?.isMainFrame == false { decisionHandler(.allow); return }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" { decisionHandler(.allow); return }
        guard scheme == "https" || scheme == "http" else { decisionHandler(.cancel); return }
        let host = url.host?.lowercased() ?? ""
        if Hosts.isChess(host) || Hosts.isLoginProvider(host) { decisionHandler(.allow); return }
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated { UIApplication.shared.open(url) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    // target=_blank-Links -> im selben WebView; window.open (z. B. Google/Apple-Login) -> eigenes Fenster.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        let host = url.host?.lowercased() ?? ""
        let allowed = Hosts.isChess(host) || Hosts.isLoginProvider(host)
        if navigationAction.navigationType == .linkActivated {
            if allowed { webView.load(navigationAction.request) }
            else if url.scheme == "https" || url.scheme == "http" { UIApplication.shared.open(url) }
            return nil
        }
        guard let presenter = topViewController() else { return nil }
        let popup = WKWebView(frame: .zero, configuration: configuration)
        popup.navigationDelegate = self
        popup.uiDelegate = self
        let controller = PopupViewController(webView: popup)
        presenter.present(UINavigationController(rootViewController: controller), animated: true)
        return popup
    }

    func webViewDidClose(_ webView: WKWebView) {
        topViewController()?.dismiss(animated: true)
    }

    // JavaScript-Dialoge (ohne diese Methoden liefert confirm() in WKWebView immer „false“)
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard let presenter = topViewController() else { completionHandler(); return }
        let alert = UIAlertController(title: frame.request.url?.host, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        presenter.present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard let presenter = topViewController() else { completionHandler(false); return }
        let alert = UIAlertController(title: frame.request.url?.host, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        presenter.present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard let presenter = topViewController() else { completionHandler(nil); return }
        let alert = UIAlertController(title: frame.request.url?.host, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(alert.textFields?.first?.text) })
        presenter.present(alert, animated: true)
    }
}

final class PopupViewController: UIViewController {
    private let webView: WKWebView
    init(webView: WKWebView) {
        self.webView = webView
        super.init(nibName: nil, bundle: nil)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) wird nicht verwendet") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Schließen", style: .done, target: self, action: #selector(close))
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }

    @objc private func close() { dismiss(animated: true) }
}

// MARK: - Engine-WebView: nur die eigene Loopback-Seite

@MainActor
final class EngineNavigationDelegate: NSObject, WKNavigationDelegate {
    var onTerminate: (() -> Void)?

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let host = navigationAction.request.url?.host
        decisionHandler(host == "127.0.0.1" ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        onTerminate?()
    }
}

// MARK: - Lokaler Datei-Server (nur Loopback, nur Resources/Engine)

final class LocalAssetServer {
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "chessplanner.local-assets")
    private let engineDirectory: URL
    private let lock = NSLock()
    private var alive = false

    var isAlive: Bool { lock.lock(); defer { lock.unlock() }; return alive }
    private func setAlive(_ value: Bool) { lock.lock(); alive = value; lock.unlock() }

    init() throws {
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("Resources/Engine", isDirectory: true),
              FileManager.default.fileExists(atPath: dir.path) else { throw AppError.missingAssets }
        engineDirectory = dir
    }

    func stop() {
        listener?.cancel()
        listener = nil
        setAlive(false)
    }

    /// Versucht erst einen vom System gewählten Port, danach einige zufällige.
    func start() async throws -> UInt16 {
        var candidates: [NWEndpoint.Port] = [.any]
        for _ in 0..<5 { candidates.append(NWEndpoint.Port(rawValue: UInt16.random(in: 49152...65000)) ?? .any) }
        for port in candidates {
            if let bound = try? await bind(port: port) { return bound }
        }
        throw AppError.serverFailed
    }

    private func bind(port: NWEndpoint.Port) async throws -> UInt16 {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)
        let newListener = try NWListener(using: params)
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, Error>) in
            var resumed = false
            newListener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
            newListener.stateUpdateHandler = { [weak self, weak newListener] state in
                switch state {
                case .ready:
                    if !resumed, let p = newListener?.port?.rawValue {
                        resumed = true
                        self?.listener = newListener
                        self?.setAlive(true)
                        continuation.resume(returning: p)
                    }
                case .failed(let error):
                    self?.setAlive(false)
                    newListener?.cancel()
                    if !resumed { resumed = true; continuation.resume(throwing: error) }
                case .cancelled:
                    self?.setAlive(false)
                default:
                    break
                }
            }
            newListener.start(queue: queue)
        }
    }

    // MARK: HTTP

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        receive(connection, buffer: Data())
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, error in
            guard let self else { connection.cancel(); return }
            var buf = buffer
            if let data { buf.append(data) }
            if let end = buf.range(of: Data("\r\n\r\n".utf8)) {
                self.respond(toHead: buf[..<end.lowerBound], on: connection)
            } else if error != nil || isComplete || buf.count > 16_384 {
                connection.cancel()
            } else {
                self.receive(connection, buffer: buf)
            }
        }
    }

    private func respond(toHead head: Data, on connection: NWConnection) {
        guard let text = String(data: head, encoding: .utf8),
              let requestLine = text.components(separatedBy: "\r\n").first else { connection.cancel(); return }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2, parts[0] == "GET" || parts[0] == "HEAD" else {
            send(connection, status: "405 Method Not Allowed", body: Data(), type: "text/plain", includeBody: false); return
        }
        let includeBody = parts[0] == "GET"
        let rawPath = String(parts[1]).components(separatedBy: "?").first ?? "/"
        let prefix = "/engine/"
        guard rawPath.hasPrefix(prefix),
              let name = String(rawPath.dropFirst(prefix.count)).removingPercentEncoding,
              !name.isEmpty, !name.contains("/"), !name.contains("\\"), !name.hasPrefix(".") else {
            send(connection, status: "404 Not Found", body: Data("Not found".utf8), type: "text/plain", includeBody: includeBody); return
        }
        let file = engineDirectory.appendingPathComponent(name)
        guard let body = try? Data(contentsOf: file) else {
            send(connection, status: "404 Not Found", body: Data("Not found".utf8), type: "text/plain", includeBody: includeBody); return
        }
        send(connection, status: "200 OK", body: body, type: Self.mimeType(for: name), includeBody: includeBody)
    }

    private static func mimeType(for name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "wasm": return "application/wasm"
        case "js": return "text/javascript; charset=utf-8"
        case "html": return "text/html; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        default: return "application/octet-stream"
        }
    }

    private func send(_ connection: NWConnection, status: String, body: Data, type: String, includeBody: Bool) {
        let header = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nAccess-Control-Allow-Origin: *\r\nCross-Origin-Resource-Policy: cross-origin\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        var response = Data(header.utf8)
        if includeBody { response.append(body) }
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }
}
