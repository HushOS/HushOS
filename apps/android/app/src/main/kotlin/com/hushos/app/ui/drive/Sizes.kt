package com.hushos.app.ui.drive

import java.util.Locale

// Sizes in words. Apart from the rows, so what only words a size (and its tests) loads no icons with it.

fun formatBytes(bytes: Long): String {
    // The web's rule, so a size reads the same everywhere: counted in 1024s, labelled as people know them
    // (KB, MB, GB, TB), whole numbers from 100 up.
    if (bytes < 1024) return "$bytes B"
    val units = arrayOf("KB", "MB", "GB", "TB")
    var value = bytes.toDouble()
    var unit = -1
    while (value >= 1024 && unit < units.size - 1) { value /= 1024; unit++ }
    return if (value >= 100) "${Math.round(value)} ${units[unit]}" else String.format(Locale.US, "%.1f %s", value, units[unit])
}

/* A quota as the web writes it: GB, or TB from 1024 GB, counted in 1024s, no trailing ".0" ("1 GB", "200 GB", "1.5 TB"). */
fun formatQuota(bytes: Long): String {
    val gib = bytes / 1_073_741_824.0
    val (value, unit) = if (gib >= 1024) gib / 1024 to "TB" else gib to "GB"
    val shown = java.text.NumberFormat.getNumberInstance().apply { maximumFractionDigits = 2 }.format(value)
    return "$shown $unit"
}

/* Space used, written like the quota beside it: "2 GB" from a gigabyte up, else the plain size ("423 MB"). */
fun formatSpace(bytes: Long): String = if (bytes >= 1_073_741_824L) formatQuota(bytes) else formatBytes(bytes)
