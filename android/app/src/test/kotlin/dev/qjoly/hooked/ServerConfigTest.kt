package dev.qjoly.hooked

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerConfigTest {
    @Test fun `pairing link`() {
        assertEquals(ServerConfig("192.168.1.20", 4123, false), ServerConfig.fromLink("hooked://connect?host=192.168.1.20&port=4123"))
        assertEquals(ServerConfig("mac.ts.net", 443, true), ServerConfig.fromLink("hooked://connect?host=https%3A%2F%2Fmac.ts.net%2F&port=443&https=1"))
        assertEquals(ServerConfig("h", 4123, false), ServerConfig.fromLink("hooked://connect?host=h&port=99999"))
        assertNull(ServerConfig.fromLink("hooked://connect?port=1"))
        assertNull(ServerConfig.fromLink("https://connect?host=h"))
        assertNull(ServerConfig.fromLink("hooked://other?host=h"))
    }

    @Test fun `pairing link with a token or a code`() {
        assertEquals(
            PairingLink(ServerConfig("hub.lan", 4123, true), token = "hkd_a+b="),
            ServerConfig.parseLink(" hooked://connect?host=hub.lan&port=4123&https=1&token=hkd_a%2Bb%3D "),
        )
        assertEquals(
            PairingLink(ServerConfig("hub.lan"), code = "ABCD-EFGH"),
            ServerConfig.parseLink("hooked://connect?host=hub.lan&code=ABCD-EFGH&x=1"),
        )
        // Blank values are no values; a link without either keeps the stored token.
        assertEquals(PairingLink(ServerConfig("h")), ServerConfig.parseLink("hooked://connect?host=h&token=&code=%20"))
        assertNull(ServerConfig.parseLink("hooked://connect?code=ABCD-EFGH"))
    }

    @Test fun `base url`() {
        assertEquals("http://h:4123", ServerConfig("h").base)
        assertEquals("https://[fd00::1]:8443", ServerConfig("fd00::1", 8443, true).base)
        assertEquals("host", ServerConfig.cleanHost(" http://host/dash "))
    }
}
