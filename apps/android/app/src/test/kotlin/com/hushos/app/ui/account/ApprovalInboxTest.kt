package com.hushos.app.ui.account

import com.hushos.app.data.account.ApprovalAnswering
import com.hushos.app.data.ApprovalServer
import com.hushos.app.data.account.ApprovalWire
import com.hushos.app.data.account.DeviceApprovals
import com.hushos.app.data.account.OpenedValues
import com.hushos.app.data.account.PromptLimit
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.account.TwoStep
import com.hushos.app.data.account.uptime
import com.hushos.app.ui.sharing.label
import com.hushos.core.deviceSigningCreate
import com.hushos.core.turnOnCodeDigest
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/*
 * The requests this phone may answer, as the app holds them (`ApprovalInbox`). What these hold:
 *
 * - they are listed and answered whether or not the server has two-step sign-in switched on: only
 *   the settings follow that flag (501), and an account that already has the step is still asked;
 * - everything held is one account's. The moment the phone's session is another one, the list,
 *   the request being answered and the values this phone opened requests with all go, even while
 *   a look for the earlier session is still out, and its reply then shows nothing and is counted
 *   nowhere: the phone's own limit keeps its record in an account file, which is the next account's;
 * - a request that turns the method on is opened by Answer, leaves the list once approved, and the
 *   code this phone drew for it stays up through later looks until Done, and is forgotten then;
 * - an approval of such a request whose answer went missing keeps its sheet, its checked reveal and
 *   its code while the list no longer has the request, and the press again sends the same approval;
 *   the server's refusal ends it, and only then is the code forgotten;
 * - the sheet's title says a self-named device of the account with the day it was added.
 */
class ApprovalInboxTest {
    private val account = ApprovalServer.ACCOUNT
    private val another = "40206e32-e631-4237-8b49-066d096eb7ed"

    @org.junit.Before
    fun clock() { uptime = { 50_000L } }

    private var http: HttpServer? = null

    @org.junit.After
    fun stop() { http?.stop(0) }

    private suspend fun waitFor(what: String, met: () -> Boolean) {
        repeat(600) { if (met()) return; delay(5) }
        fail("Never happened: $what")
    }

    private fun key(userId: String) = Shared.DeviceIdentity(userId, "h", "d", deviceSigningCreate().seed)

    /* What the phone holds, which a test changes under the inbox as a sign-in elsewhere does, and what the inbox said. */
    private inner class Phone(scope: CoroutineScope, @Volatile var session: Shared.Session?, @Volatile var key: Shared.DeviceIdentity?, wire: (Shared.Session) -> ApprovalWire) {
        val said: MutableList<Pair<String, Boolean>> = Collections.synchronizedList(mutableListOf())
        val opened = OpenedValues()
        /* The limit's record (`approval-prompts.json`, an account file), and every write to it. */
        @Volatile var record = ""
        val writes: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val inbox = ApprovalInbox(
            scope, { session }, { key }, wire, { PromptLimit({ record }, { record = it; writes += it }) },
            sessionEnded = { fail("signed out") }, notify = { words, important -> said += words to important }, opened = opened,
        )
    }

    @Test
    fun requestsAreListedAndAnsweredOnAServerThatHasTwoStepSwitchedOff(): Unit = runBlocking {
        // An older self-hosted server with TWO_STEP_ENABLED off: the settings route answers 501, and the approvals routes answer as they always do.
        val approvals = ApprovalServer()
        approvals.asked()
        val asked: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val made = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        made.createContext("/") { exchange ->
            val path = exchange.requestURI.path
            asked += path
            val sent = exchange.requestBody.readBytes().toString(Charsets.UTF_8).ifEmpty { null }
            val (code, text) = if (path.startsWith("/api/auth/approvals")) approvals.wire().send(exchange.requestMethod, path, sent, null).let { it.status to it.text }
            else 501 to """{"message":"Two-step sign-in isn’t available on this server."}"""
            val bytes = text.toByteArray()
            exchange.sendResponseHeaders(code, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
            exchange.close()
        }
        made.start()
        http = made
        val session = Shared.Session("http://127.0.0.1:${made.address.port}", "session-token", account)
        // The settings: nothing of two-step is shown here.
        assertNull(withContext(Dispatchers.IO) { TwoStep.status(session) })
        // The inbox, over the same server: the request is listed, without asking the settings anything.
        val phone = Phone(this, session, key(account), ApprovalWire::signedIn)
        phone.inbox.loadNow()
        val prompt = phone.inbox.prompts.single()
        assertEquals(approvals.requestId, prompt.id)
        assertEquals(1, asked.count { it == "/api/auth/two-step" })
        // And it is answered: its sheet opens, says what is asked, and what it decides reaches the server.
        phone.inbox.answer(prompt)
        val sheet = phone.inbox.answering!!
        assertEquals("Sign-in on a new device calling itself “Chrome on Windows”", sheet.asks)
        assertNull(sheet.note)
        sheet.end(ApprovalAnswering.Ending.DENIED)
        waitFor("the close") { phone.said.isNotEmpty() }
        assertEquals(listOf("Denied" to false), phone.said.toList())
        assertEquals("denied", approvals.deniedFor)
        assertTrue(phone.inbox.prompts.isEmpty())
        assertNull(phone.inbox.answering)
        assertEquals(1, asked.count { it == "/api/auth/two-step" })
    }

    @Test
    fun aRequestThatChoseThisPhoneSaysSoUnderWhatIsAsked(): Unit = runBlocking {
        val server = ApprovalServer()
        server.asked(purpose = "device-approval")
        server.deviceName = "Maya’s Laptop"
        server.selfNamed = false
        server.chosen = true
        val session = Shared.Session("http://step.test", "session-token", account)
        val phone = Phone(this, session, key(account)) { server.wire(it) }
        phone.inbox.loadNow()
        phone.inbox.answer(phone.inbox.prompts.single())
        val sheet = phone.inbox.answering!!
        assertEquals("Turn on Approve on another device on Maya’s Laptop", sheet.asks)
        assertEquals("The other device asked for this device to approve.", sheet.note)
        phone.inbox.dismiss()

        // The request that first turns the method on: the name is the asking device's own word, and the sheet's
        // title says so, with the day it was added as this phone words a day.
        val first = ApprovalServer()
        first.asked(purpose = "device-approval")
        first.deviceName = "Maya’s Laptop"
        first.selfNamed = true
        first.chosen = true
        first.addedAt = "2025-09-03T12:00:00.000Z"
        val other = Phone(this, session, key(account)) { first.wire(it) }
        other.inbox.loadNow()
        other.inbox.answer(other.inbox.prompts.single())
        val day = DeviceApprovals.addedDay("2025-09-03T12:00:00.000Z")
        assertTrue("$day", day!!.endsWith(" Sept 2025"))
        assertEquals("Turn on Approve on another device on a device calling itself “Maya’s Laptop”, added $day", other.inbox.answering!!.asks)
        // The sheet shows it in parts: the device's own word is under Calls itself, never under Device.
        val details = other.inbox.answering!!.details
        assertEquals("Turn on Approve on another device", details.what)
        assertEquals(listOf("Calls itself" to "“Maya’s Laptop”, added $day"), details.rows.map { it.label to it.value })
        other.inbox.dismiss()
    }

    @Test
    fun aRequestThatTurnsTheMethodOnIsOpenedByAnswerLeavesTheListOnceApprovedAndItsCodeStaysUntilDone(): Unit = runBlocking {
        fun asked(): Triple<ApprovalServer, Phone, Pair<String, String>> {
            val server = ApprovalServer()
            val made = server.asked(purpose = "device-approval")
            server.chosen = true
            val phone = Phone(this, Shared.Session("http://step.test", "session-token", account), key(account)) { server.wire(it) }
            return Triple(server, phone, made)
        }
        /* Answer, the other device's reveal, Approve: the code is up. */
        suspend fun approved(server: ApprovalServer, phone: Phone, made: Pair<String, String>): ApprovalAnswer {
            phone.inbox.loadNow()
            phone.inbox.answer(phone.inbox.prompts.single())
            val sheet = phone.inbox.answering!!
            // Answer was the press: the request is opened with nothing more chosen.
            waitFor("the open") { server.state == "opened" }
            server.reveal = made
            server.state = "revealed"
            waitFor("Approve") { sheet.phase == ApprovalAnswer.Phase.CONFIRM }
            sheet.approve()
            waitFor("the code") { sheet.phase == ApprovalAnswer.Phase.SHOWING }
            // The code that is up is the one this phone drew, whose digest the server was given; it is remembered while it is up.
            assertEquals(server.codeDigest, turnOnCodeDigest(server.requestId, sheet.code!!))
            assertTrue(!phone.opened.isEmpty)
            return sheet
        }
        val (server, phone, made) = asked()
        val sheet = approved(server, phone, made)
        // Approved: nobody is asked to answer it any more, at once.
        assertTrue(phone.inbox.prompts.isEmpty())
        // The server no longer lists it, and looks go on: the sheet neither closes nor says the request is over.
        repeat(3) { phone.inbox.loadNow() }
        delay(40)
        assertTrue(phone.inbox.answering === sheet)
        assertEquals(ApprovalAnswer.Phase.SHOWING, sheet.phase)
        assertTrue(phone.said.isEmpty())
        // Done: closed, with the brief confirmation, and the code is forgotten.
        sheet.done()
        assertNull(phone.inbox.answering)
        assertEquals(listOf("Approved" to false), phone.said.toList())
        assertTrue(phone.opened.isEmpty)

        // Closed without Done, the code up: the request was approved, so nothing of it is left to answer or to say.
        val (again, other, second) = asked()
        approved(again, other, second)
        other.inbox.dismiss()
        assertNull(other.inbox.answering)
        assertTrue(other.inbox.prompts.isEmpty())
        assertTrue(other.said.isEmpty())
        assertTrue(again.calls("/deny").isEmpty())
        assertTrue(other.opened.isEmpty)
    }

    @Test
    fun anApprovalWhoseAnswerWentMissingKeepsItsSheetAndItsCodeOnceTheListNoLongerHasTheRequest(): Unit = runBlocking {
        val session = Shared.Session("http://step.test", "session-token", account)
        /* Answer and the other device's reveal: Approve is next. `cut` drops the first approval's answer after the server took it. */
        suspend fun ready(server: ApprovalServer, cut: Boolean = false): Pair<Phone, ApprovalAnswer> {
            val made = server.asked(purpose = "device-approval")
            server.chosen = true
            val once = AtomicBoolean(cut)
            val phone = Phone(this, session, key(account)) { held ->
                val real = server.wire(held)
                ApprovalWire(held) { method, path, body, stepToken ->
                    val reply = real.send(method, path, body, stepToken)
                    if (path.endsWith("/approve") && once.compareAndSet(true, false)) throw java.io.IOException("Connection reset")
                    reply
                }
            }
            phone.inbox.loadNow()
            phone.inbox.answer(phone.inbox.prompts.single())
            val sheet = phone.inbox.answering!!
            waitFor("the open") { server.state == "opened" }
            server.reveal = made
            server.state = "revealed"
            waitFor("Approve") { sheet.phase == ApprovalAnswer.Phase.CONFIRM }
            return phone to sheet
        }
        fun digests(server: ApprovalServer) = server.calls("/approve").map { it.body.getString("codeDigest") }

        // The approval reached the server, which answered with a gateway's page: approved there, unknown here.
        val server = ApprovalServer()
        val (phone, sheet) = ready(server)
        server.loseApproveReply = true
        sheet.approve()
        waitFor("the lost reply") { sheet.error.isNotEmpty() }
        assertEquals("approved", server.state)
        val kept = server.codeDigest!!
        // The looks go on, and the list no longer has the request: nobody else is asked to answer it.
        repeat(3) { phone.inbox.loadNow() }
        delay(40)
        assertTrue(phone.inbox.prompts.isEmpty())
        // The sheet is still that request's, unsettled: not closed, not called over, its code not shown and not thrown away.
        assertTrue(phone.inbox.answering === sheet)
        assertEquals(server.requestId, sheet.id)
        assertEquals(ApprovalAnswer.Phase.CONFIRM, sheet.phase)
        assertTrue(sheet.unsure)
        assertEquals(com.hushos.app.data.account.StepWords.LOST_CHANGE, sheet.error)
        assertNull(sheet.code)
        assertTrue(phone.said.isEmpty())
        assertTrue(!phone.opened.isEmpty)
        // The press again: the same approval, and the code that comes up is the one whose digest the server took the first time.
        sheet.approve()
        waitFor("the code") { sheet.phase == ApprovalAnswer.Phase.SHOWING }
        assertEquals(listOf(kept, kept), digests(server))
        assertEquals(kept, turnOnCodeDigest(server.requestId, sheet.code!!))
        assertTrue(!sheet.unsure)
        assertTrue(phone.said.isEmpty())
        // Up through later looks, until Done.
        repeat(2) { phone.inbox.loadNow() }
        assertTrue(phone.inbox.answering === sheet)
        sheet.done()
        assertEquals(listOf("Approved" to false), phone.said.toList())
        assertTrue(phone.opened.isEmpty)

        // Nothing came back at all, and the request is over by the time of the next press (it ran out): it left the list
        // just the same, and the sheet cannot tell the two apart, so it stays. The server's refusal is what ends it.
        val over = ApprovalServer()
        val (other, unsettled) = ready(over, cut = true)
        unsettled.approve()
        waitFor("the missing answer") { unsettled.error.isNotEmpty() }
        assertEquals(com.hushos.app.data.platform.Problems.OFFLINE, unsettled.error)
        over.set("ended", "expired")
        repeat(3) { other.inbox.loadNow() }
        assertTrue(other.inbox.prompts.isEmpty())
        assertTrue(other.inbox.answering === unsettled)
        assertTrue(unsettled.unsure)
        assertTrue(other.said.isEmpty())
        val drawn = digests(over).single()
        unsettled.approve()
        waitFor("the refusal") { other.said.isNotEmpty() }
        // The same approval was what the server refused: closed with its words, until read, and nothing of the request is kept.
        assertEquals(listOf(drawn, drawn), digests(over))
        assertEquals(listOf("This request is over." to true), other.said.toList())
        assertNull(other.inbox.answering)
        assertNull(unsettled.code)
        assertTrue(other.opened.isEmpty)
    }

    /* Two accounts on one phone, each with its own server; a look for the first can be held on its way back. */
    private inner class TwoAccounts(scope: CoroutineScope) {
        val first = Shared.Session("http://step.test", "token-a", account)
        val second = Shared.Session("http://step.test", "token-b", another)
        /* The two accounts' requests are of different classes, so one counted in the other's record would change it. */
        val firstServer = ApprovalServer().apply { asked(); klass = "known" }
        val secondServer = ApprovalServer().apply { asked(purpose = "password") }
        /* The next list asked for under the first session waits at `release`; `held` says it has been asked for. */
        val hold = AtomicBoolean(false)
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val phone = Phone(scope, first, key(account)) { session ->
            if (session != first) secondServer.wire(session)
            else firstServer.wire(first).let { real ->
                ApprovalWire(first) { method, path, body, stepToken ->
                    val reply = real.send(method, path, body, stepToken)
                    if (method == "GET" && hold.compareAndSet(true, false)) { held.countDown(); release.await() }
                    reply
                }
            }
        }

        /* The other account signs in on the phone, by a road this inbox's own view model never saw (the file picker's sign-in). */
        fun switch() {
            phone.session = second
            phone.key = key(another)
            // Signing out wiped the first account's files, the limit's record among them: what is there now is the second's.
            phone.record = ""
            phone.writes.clear()
        }

        /* Whatever a test finds, the held look is let go: a failed check must fail the test, not leave it waiting. */
        suspend fun <T> letGoAfter(block: suspend () -> T): T = try { block() } finally { release.countDown() }
    }

    @Test
    fun theMomentTheSessionIsAnothersEverythingHeldGoesAndALateListForTheEarlierOneShowsNothing(): Unit = runBlocking {
        val two = TwoAccounts(this)
        val phone = two.phone
        // Under the first account: its request is listed, being answered, and opened with a value this phone made.
        phone.inbox.loadNow()
        val prompt = phone.inbox.prompts.single()
        assertEquals("login", prompt.purpose)
        phone.inbox.answer(prompt)
        phone.inbox.answering!!.typing()
        waitFor("the open") { !phone.opened.isEmpty }
        // (The sheet's own first look for the reveal goes by before one is held.)
        delay(150)
        // A look for the first account is out, its reply on the way.
        two.hold.set(true)
        val late = launch { phone.inbox.loadNow() }
        two.letGoAfter {
            assertTrue("the look never went out", withContext(Dispatchers.IO) { two.held.await(10, TimeUnit.SECONDS) })
            // The phone is the second account's now, and the next look comes while the first one's is still out.
            two.switch()
            phone.inbox.loadNow()
            // At once, not when the earlier look comes back: nothing of the first account is left, and the second's own are read.
            assertNull(phone.inbox.answering)
            assertTrue(phone.opened.isEmpty)
            assertEquals(listOf("password"), phone.inbox.prompts.map { it.purpose })
            // The second account's own list was counted in its own record, once.
            assertEquals(1, phone.writes.size)
        }
        // The first account's list arrives after the switch: it shows nothing, and adds nothing to that record.
        late.join()
        assertEquals(1, phone.writes.size)
        assertEquals(listOf("password"), phone.inbox.prompts.map { it.purpose })
        assertNull(phone.inbox.answering)
        assertTrue(phone.opened.isEmpty)
    }

    @Test
    fun aListForASessionThatIsNoLongerThePhonesShowsNothingEvenWithNoLookSince(): Unit = runBlocking {
        val two = TwoAccounts(this)
        val phone = two.phone
        two.hold.set(true)
        val late = launch { phone.inbox.loadNow() }
        two.letGoAfter {
            assertTrue("the look never went out", withContext(Dispatchers.IO) { two.held.await(10, TimeUnit.SECONDS) })
            // The session changed while the list was out, and nothing has looked since.
            two.switch()
        }
        late.join()
        assertTrue(phone.inbox.prompts.isEmpty())
        // Nor is it counted: the limit's record is the second account's now, and the first account's list wrote nothing into it.
        assertTrue(phone.writes.isEmpty())
        assertEquals("", phone.record)
        // The next look reads the second account's own, and counts it there.
        phone.inbox.loadNow()
        assertEquals(listOf("password"), phone.inbox.prompts.map { it.purpose })
        assertEquals(1, phone.writes.size)
        // Signed out: nothing is held, and nothing is asked.
        val looks = two.secondServer.calls.size
        phone.session = null
        phone.inbox.loadNow()
        assertTrue(phone.inbox.prompts.isEmpty())
        assertEquals(looks, two.secondServer.calls.size)
    }
}
