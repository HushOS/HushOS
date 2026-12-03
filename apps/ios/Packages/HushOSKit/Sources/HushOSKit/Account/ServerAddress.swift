import Foundation

/* Which HushOS server to sign in to, as a person types it: the iPhone app's rule and the Mac app's. */
public enum ServerAddress {
    public struct Problem: Error, Equatable { public let message: String }

    /*
     * A server address as typed: a bare host gets https://, a trailing slash goes. Only https,
     * except plain http to this Mac or the local network in a debug build (a dev server).
     */
    public static func checked(_ typed: String) -> Result<String, Problem> {
        // Android's three messages, word for word.
        let notAddress = Problem(message: "That isn’t a web address. It looks like https://hush.example.org.")
        var value = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        while value.hasSuffix("/") { value.removeLast() }
        if !value.contains("://") { value = "https://" + value }
        guard !value.contains(where: \.isWhitespace), let url = URL(string: value), let host = url.host(), !host.isEmpty,
              host.contains(".") || host == "localhost" else { return .failure(notAddress) }
        guard url.path().isEmpty || url.path() == "/", url.query() == nil, url.fragment() == nil else {
            return .failure(Problem(message: "Use just the server’s address, without a path, like https://hush.example.org."))
        }
        switch url.scheme?.lowercased() {
        case "https":
            return .success(value)
        case "http":
            #if DEBUG
            if isLocal(host) { return .success(value) }
            #endif
            return .failure(Problem(message: "Use an address that starts with https://."))
        default:
            return .failure(notAddress)
        }
    }

    /* This Mac or the local network: localhost, .local names and private IPv4 ranges. */
    public static func isLocal(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") || host.hasPrefix("127.") || host.hasPrefix("10.") || host.hasPrefix("192.168.") { return true }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        return parts.count == 4 && parts[0] == 172 && (16...31).contains(parts[1])
    }
}
