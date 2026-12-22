package com.hushos.app.ui.account

import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.account.SignupCodeRefusal
import com.hushos.app.data.platform.Problems
import com.hushos.app.ui.account.SignupFlow.Doing
import com.hushos.app.ui.account.SignupFlow.Step
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * Sign-up's steps against answers that come late, out of turn or not at all: the iPhone's SignupFlowTests, case for
 * case. Each request waits until the test answers it.
 */
class SignupFlowTest {
    private val origin = "https://signup.test"
    private val maya = "maya@example.org"
    private fun enrollment(token: String) = Auth.SignupEnrollment(maya, token, origin)
    private val wrong = SignupCodeRefusal("That isn’t the code. Check the newest email.", linkOnly = false)
    private val spent = AuthFailure("This link has expired or was already used.")

    /* The requests under way, answered by hand, in the order they were made. */
    private class Server : SignupFlow.Requests {
        val asked = mutableListOf<String>()
        private val waiting = ArrayDeque<CompletableDeferred<Any?>>()
        private suspend fun ask(what: String): Any? = CompletableDeferred<Any?>().also { asked += what; waiting += it }.await()
        override suspend fun send(origin: String, email: String) = ask("send $email") as String?
        override suspend fun check(origin: String, email: String, handle: String, code: String) = ask("check $handle $code") as Auth.SignupEnrollment
        override suspend fun open(origin: String, token: String) = ask("open $token") as Auth.SignupEnrollment
        override suspend fun settle() {}

        /* Everything already started has run as far as it can. */
        suspend fun quiet() = repeat(50) { yield() }
        suspend fun answer(value: Any?) { quiet(); waiting.removeFirst().complete(value); quiet() }
        suspend fun fail(error: Exception) { quiet(); waiting.removeFirst().completeExceptionally(error); quiet() }
    }

    private fun flow(server: Server, heard: MutableList<String> = mutableListOf()) = SignupFlow(server) { heard += it }

    /* At "Enter the code", with the handle the email came with. */
    private suspend fun CoroutineScope.atCode(server: Server): SignupFlow {
        val flow = flow(server)
        launch { flow.send(maya, origin) }
        server.answer("first")
        assertEquals(Step.Code, flow.step)
        return flow
    }

    /* As the field does it. */
    private fun CoroutineScope.type(text: String, flow: SignupFlow) { if (flow.type(text)) launch { flow.check() } }

    /* Requests a test leaves unanswered end with it. */
    private fun test(body: suspend CoroutineScope.() -> Unit) = runBlocking { val scope = this; body(); scope.coroutineContext[kotlinx.coroutines.Job]!!.children.forEach { it.cancel() } }

    @Test
    fun theSixthDigitSendsTheCodeOnceAndOpensTheDetails() = test {
        val server = Server()
        val flow = atCode(server)
        type("48210", flow)
        server.quiet()
        assertEquals(1, server.asked.size)
        // Pasted with a space, and the field reporting itself again while it is checked.
        type("482 107", flow)
        server.quiet()
        type("482107", flow)
        launch { flow.check() }
        server.quiet()
        server.answer(enrollment("e"))
        assertEquals(listOf("send $maya", "check first 482107"), server.asked)
        assertEquals(Step.Details(enrollment("e")), flow.step)
        // The handle is spent with it: nothing left over can be checked again.
        launch { flow.check() }
        server.quiet()
        assertEquals(2, server.asked.size)
    }

    @Test
    fun aWrongCodeEmptiesTheFieldAndIsSaidEachTime() = test {
        val server = Server()
        val flow = atCode(server)
        for (time in 1..2) {
            type("000000", flow)
            server.fail(wrong)
            assertEquals(Triple(Step.Code, "", time), Triple(flow.step, flow.code, flow.refusals))
            assertEquals(wrong.said, flow.wrong)
        }
        type("4", flow)
        assertEquals("", flow.wrong)
    }

    @Test
    fun aRequestThatDidNotGetThroughKeepsTheDigits() = test {
        val server = Server()
        val flow = atCode(server)
        type("482107", flow)
        server.fail(AuthUnreachable())
        assertEquals(Triple("482107", Problems.OFFLINE, ""), Triple(flow.code, flow.failed, flow.wrong))
        launch { flow.check() }
        server.answer(enrollment("e"))
        assertEquals(Step.Details(enrollment("e")), flow.step)
    }

    @Test
    fun aCodeThatCanNoLongerDoItLeavesTheLink() = test {
        val server = Server()
        val flow = atCode(server)
        type("482107", flow)
        server.fail(SignupCodeRefusal("Too many wrong codes. Open the link in the email instead.", linkOnly = true))
        assertEquals(Triple(Step.Inbox, "Too many wrong codes. Open the link in the email instead.", maya), Triple(flow.step, flow.note, flow.address))
        // A new email brings a new code.
        launch { flow.sendAgain() }
        server.answer("second")
        assertEquals(Step.Code to "", flow.step to flow.note)
    }

    @Test
    fun anEmailWithoutACodeShowsTheInbox() = test {
        val server = Server()
        val flow = flow(server)
        launch { flow.send(maya, origin) }
        server.answer(null)
        assertEquals(Step.Inbox to maya, flow.step to flow.address)
    }

    @Test
    fun digitsTypedWhileANewCodeIsOnItsWayGoWithTheNewOne() = test {
        val server = Server()
        val flow = atCode(server)
        type("1234", flow)
        launch { flow.sendAgain() }
        server.quiet()
        // The old email's digits don't wait to be completed by the new one's.
        assertEquals("", flow.code)
        type("482107", flow)
        server.quiet()
        assertEquals(2, server.asked.size)
        server.answer("second")
        assertEquals("check second 482107", server.asked.last())
    }

    @Test
    fun aRefusedNewCodeLeavesTheOldOneGood() = test {
        val server = Server()
        val flow = atCode(server)
        launch { flow.sendAgain() }
        server.quiet()
        type("482107", flow)
        server.fail(AuthFailure("Too many emails. Try again in an hour."))
        assertEquals(Triple(Step.Code, "Too many emails. Try again in an hour.", "482107"), Triple(flow.step, flow.failed, flow.code))
        launch { flow.check() }
        server.quiet()
        assertEquals("check first 482107", server.asked.last())
    }

    @Test
    fun anAnswerForAnAddressLeftBehindIsDropped() = test {
        val server = Server()
        val flow = atCode(server)
        type("482107", flow)
        server.quiet()
        flow.leave()
        launch { flow.send("other@example.org", origin) }
        server.quiet()
        server.answer(enrollment("old"))
        assertEquals(Step.Email to Doing.SENDING, flow.step to flow.doing)
        server.answer("new")
        assertEquals(Triple(Step.Code, "other@example.org", ""), Triple(flow.step, flow.address, flow.code))
    }

    @Test
    fun theServerOfAnEmailThatWentOutIsHeardEvenAfterLeaving() = test {
        val server = Server()
        val heard = mutableListOf<String>()
        val flow = flow(server, heard)
        launch { flow.send(maya, origin) }
        server.quiet()
        flow.leave()
        server.answer("first")
        assertEquals(listOf(origin) to Step.Email, heard to flow.step)
        launch { flow.send(maya, "https://other.test") }
        server.fail(AuthUnreachable())
        assertEquals(listOf(origin), heard)
    }

    /* A password typed for one address must never make the account of another. */
    @Test
    fun anotherConfirmedAddressStartsTheNameAndPasswordAgain() = test {
        val server = Server()
        val flow = atCode(server)
        type("482107", flow)
        server.answer(enrollment("by code"))
        val form = flow.form
        launch { flow.openLink("dead", origin) }
        server.fail(spent)
        assertEquals(form, flow.form)
        // The same address again, by a newer email: what was typed is still for it.
        launch { flow.openLink("newer", origin) }
        server.answer(enrollment("newer"))
        assertEquals(Step.Details(enrollment("newer")) to form, flow.step to flow.form)
        launch { flow.openLink("another", origin) }
        server.answer(Auth.SignupEnrollment("other@example.org", "o", origin))
        assertNotEquals(form, flow.form)
    }

    @Test
    fun theLinkOpensTheDetailsAfterTheAppWasStopped() = test {
        val server = Server()
        val flow = flow(server)
        launch { flow.openLink("token", origin) }
        server.quiet()
        assertEquals(Step.OpeningLink, flow.step)
        server.answer(enrollment("e"))
        assertEquals(Step.Details(enrollment("e")), flow.step)
        // The same link, delivered or tapped again: its token is spent, and the details stand.
        launch { flow.openLink("token", origin) }
        server.quiet()
        assertEquals(listOf("open token") to "", server.asked to flow.note)
    }

    @Test
    fun aLinkWaitsForTheCodeBeingChecked() = test {
        val server = Server()
        val flow = atCode(server)
        type("482107", flow)
        server.quiet()
        launch { flow.openLink("token", origin) }
        server.quiet()
        assertEquals("check first 482107", server.asked.last())
        server.answer(enrollment("by code"))
        assertEquals("open token", server.asked.last())
        // The code was used, so its email's link is spent: said over the details, which stay.
        server.fail(spent)
        assertEquals(Step.Details(enrollment("by code")) to "Your email is already confirmed.", flow.step to flow.note)
    }

    @Test
    fun aLinkThatWaitedOpensAfterTheOneBeforeItWasLeftButNotAfterSignUpWas() = test {
        for ((leave, opened) in listOf<Pair<(SignupFlow) -> Unit, List<String>>>(
            { it: SignupFlow -> it.leave() } to listOf("open one", "open two"),
            { it: SignupFlow -> it.close() } to listOf("open one"),
        )) {
            val server = Server()
            val flow = flow(server)
            launch { flow.openLink("one", origin) }
            server.quiet()
            launch { flow.openLink("two", origin) }
            server.quiet()
            leave(flow)
            server.answer(enrollment("one"))
            assertEquals(opened, server.asked)
        }
    }

    @Test
    fun aDeadLinkLeavesTheCodeToType() = test {
        val server = Server()
        val flow = atCode(server)
        type("48", flow)
        launch { flow.openLink("token", origin) }
        server.fail(spent)
        assertEquals(Step.Code to "This link has expired. Type the code from the email.", flow.step to flow.failed)
        type("482107", flow)
        server.quiet()
        assertEquals("check first 482107", server.asked.last())
    }

    @Test
    fun aLinkThatFailedCanBeTriedAgain() = test {
        val server = Server()
        val flow = flow(server)
        launch { flow.openLink("token", origin) }
        server.fail(AuthUnreachable())
        assertEquals(Step.LinkFailed(Problems.OFFLINE), flow.step)
        launch { flow.openLink("token", origin) }
        server.answer(enrollment("e"))
        assertEquals(Step.Details(enrollment("e")), flow.step)
    }

    @Test
    fun noLinkReplacesTheDetailsAnAccountIsBeingMadeFrom() = test {
        val server = Server()
        val flow = flow(server)
        launch { flow.openLink("one", origin) }
        server.answer(enrollment("one"))
        launch { flow.openLink("two", origin) }
        server.quiet()
        flow.create()
        server.answer(enrollment("two"))
        assertEquals(Step.Details(enrollment("one")), flow.step)
        assertTrue(flow.creating)
    }
}
