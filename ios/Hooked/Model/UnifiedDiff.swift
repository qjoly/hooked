import Foundation

enum DiffLine: Equatable, Sendable {
    case same(String)
    case add(String)
    case del(String)
    /// Unchanged lines left out between hunks.
    case gap(Int)
}

enum UnifiedDiff {
    /// Line diff with `context` lines around each change; nil when the file is too big to diff here.
    static func lines(old: String, new: String, context: Int = 3) -> [DiffLine]? {
        let a = split(old), b = split(new)
        guard a.count + b.count <= 20_000 else { return nil }
        var removed = Set<Int>(), inserted = Set<Int>()
        for change in b.difference(from: a) {
            switch change {
            case .remove(let o, _, _): removed.insert(o)
            case .insert(let o, _, _): inserted.insert(o)
            }
        }
        var all: [DiffLine] = []
        var i = 0, j = 0
        while i < a.count || j < b.count {
            if i < a.count, removed.contains(i) { all.append(.del(a[i])); i += 1 }
            else if j < b.count, inserted.contains(j) { all.append(.add(b[j])); j += 1 }
            else if i < a.count, j < b.count { all.append(.same(a[i])); i += 1; j += 1 }
            else { break }
        }
        var keep = [Bool](repeating: false, count: all.count)
        for (k, l) in all.enumerated() where !isSame(l) {
            for n in max(0, k - context)...min(all.count - 1, k + context) { keep[n] = true }
        }
        var out: [DiffLine] = []
        var skipped = 0
        for (k, l) in all.enumerated() {
            if keep[k] {
                if skipped > 0 { out.append(.gap(skipped)); skipped = 0 }
                out.append(l)
            } else {
                skipped += 1
            }
        }
        if skipped > 0 && !out.isEmpty { out.append(.gap(skipped)) }
        return out
    }

    private static func split(_ s: String) -> [String] {
        guard !s.isEmpty else { return [] }
        var lines = s.components(separatedBy: "\n")
        if lines.last == "" { lines.removeLast() }
        return lines
    }

    private static func isSame(_ l: DiffLine) -> Bool {
        if case .same = l { return true }
        return false
    }
}
