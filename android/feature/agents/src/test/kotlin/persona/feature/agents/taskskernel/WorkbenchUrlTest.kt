package persona.feature.agents.taskskernel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WorkbenchUrlTest {
    @Test fun preservesProxyPathAndEncodesOnlyManager() {
        assertEquals(
            "https://example.org:8443/a%20b/sub/workbench?manager=other%2Bteam%26mode%3D1",
            workbenchUrl("https://example.org:8443/a%20b/sub/?unused=discarded#fragment", "other+team&mode=1"),
        )
        assertEquals(
            "http://[::1]:8000/workbench?manager=assistant",
            workbenchUrl("http://[::1]:8000", "assistant"),
        )
    }

    @Test fun rejectsUnknownDestinationsAndEmbeddedCredentials() {
        listOf(null, "", "/relative", "file:///test", "https://user@example.org", "https://example.org:88888")
            .forEach { assertNull(workbenchUrl(it, "assistant")) }
        assertNull(workbenchUrl("https://example.org/", " "))
    }
}
