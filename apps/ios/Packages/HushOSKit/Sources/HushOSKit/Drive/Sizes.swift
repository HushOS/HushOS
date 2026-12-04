import Foundation

/* The web's formatQuota: GB (TB from 1024 GB), up to two decimals and no trailing zeros, so "1 GB", "200 GB", "1.5 TB". */
public func formatQuota(_ value: Int64) -> String {
    let gib = Double(value) / 1_073_741_824
    let (amount, unit) = gib >= 1024 ? (gib / 1024, "TB") : (gib, "GB")
    return amount.formatted(.number.precision(.fractionLength(0 ... 2))) + " " + unit
}

/* Space beside a quota: like the quota from 1 GB up ("2 GB", never "2.0 GB"), formatBytes below it. */
public func formatSpace(_ value: Int64) -> String {
    value >= 1_073_741_824 ? formatQuota(value) : formatBytes(value)
}

/* The web's rule (apps/web/src/lib/drive/drive.ts formatBytes): counted in 1024s, labelled KB, MB, GB, TB; whole numbers from 100 up. */
public func formatBytes(_ value: Int64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"]
    var n = Double(max(value, 0))
    var unit = 0
    while n >= 1024 && unit < units.count - 1 { n /= 1024; unit += 1 }
    if unit == 0 { return "\(Int(n)) B" }
    return n >= 100 ? "\(Int(n.rounded())) \(units[unit])" : String(format: "%.1f %@", n, units[unit])
}
