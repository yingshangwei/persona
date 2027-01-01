package persona.feature.agents.taskskernel

import java.net.URI
import java.net.URLEncoder

/** The browser signs in independently. Keep only the selected hub origin and reverse-proxy prefix. */
internal fun workbenchUrl(address: String?, manager: String): String? {
    if (address.isNullOrBlank() || manager.isBlank()) return null
    val base = runCatching { URI(address.trim()) }.getOrNull() ?: return null
    if (base.scheme?.lowercase() !in setOf("https", "http") || base.host.isNullOrBlank() ||
        base.rawUserInfo != null || base.port !in -1..65535 || base.port == 0
    ) return null
    val prefix = base.rawPath.orEmpty().trimEnd('/')
    val assistant = URLEncoder.encode(manager, "UTF-8")
    return "${base.scheme}://${base.rawAuthority}$prefix/workbench?manager=$assistant"
}
