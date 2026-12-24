package com.hushos.app.data.drive.cutoff

import java.net.HttpURLConnection
import java.net.URL
import java.net.URLConnection
import java.net.URLStreamHandler
import java.util.concurrent.CountDownLatch

/*
 * `cutoff://` addresses, for the test that names this package in `java.protocol.handler.pkgs`: a request waits until it is cut off from
 * another thread, which it answers as the JDK can, with a RuntimeException. Under `/fault` it throws one by itself, at once.
 */
class Handler : URLStreamHandler() {
    override fun openConnection(url: URL): URLConnection = Connection(url)

    private class Connection(url: URL) : HttpURLConnection(url) {
        private val gone = CountDownLatch(1)
        override fun connect() {}
        override fun usingProxy() = false
        override fun disconnect() = gone.countDown()
        override fun getOutputStream() = java.io.ByteArrayOutputStream()
        override fun getResponseCode(): Int {
            asked.release()
            if (!url.path.startsWith("/fault")) gone.await()
            throw IllegalStateException("not as documented")
        }
    }

    companion object {
        /* One for each request that waits. */
        val asked = java.util.concurrent.Semaphore(0)
    }
}
