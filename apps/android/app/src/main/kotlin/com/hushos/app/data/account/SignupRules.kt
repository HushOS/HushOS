package com.hushos.app.data.account

/*
 * What sign-up checks before anything is sent, in the web's words (apps/web/src/lib/platform/form.ts and
 * the register page). The password rule matters most: OPAQUE means the server never sees the
 * password, so this check is the only one there is. Lengths count UTF-16 units, as JavaScript's
 * `length` does (packages/crypto checkPassword), so a password the web refuses is refused here.
 */
object SignupRules {
    const val PASSWORD_MIN = 12
    const val PASSWORD_MAX = 128
    const val NAME_MAX = 100
    private const val EMAIL_MAX = 254
    private val EMAIL = Regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")

    fun email(value: String): String? {
        val address = value.trim()
        return if (address.length > EMAIL_MAX || !EMAIL.matches(address)) "Enter an email address like name@example.com." else null
    }

    fun agreed(agreed: Boolean): String? = if (agreed) null else "Agree to the terms to carry on."

    fun name(value: String): String? {
        val name = value.trim()
        return when {
            name.isEmpty() -> "Enter your name."
            name.length > NAME_MAX -> "Use no more than $NAME_MAX characters."
            else -> null
        }
    }

    fun password(value: String): String? = when {
        value.length < PASSWORD_MIN -> "Use at least $PASSWORD_MIN characters."
        value.length > PASSWORD_MAX -> "Use no more than $PASSWORD_MAX characters."
        else -> null
    }

    fun confirm(password: String, confirm: String): String? = if (password != confirm) "The passwords don’t match." else null
}

/* How hard a password would be to guess, as it is typed: the web's and the iPhone's words (StrengthHint, PasswordHint). */
data class PasswordStrength(val score: Int, val label: String, val hint: String) {
    companion object {
        fun of(password: String): PasswordStrength {
            if (password.isEmpty()) return PasswordStrength(0, "", "At least ${SignupRules.PASSWORD_MIN} characters. A few unrelated words work well.")
            val left = SignupRules.PASSWORD_MIN - password.length
            if (left > 0) return PasswordStrength(0, "Too short", "$left more ${if (left == 1) "character" else "characters"} to go.")
            if (password.length > SignupRules.PASSWORD_MAX) return PasswordStrength(0, "Too long", "Use no more than ${SignupRules.PASSWORD_MAX} characters.")
            val kinds = listOf<(Char) -> Boolean>(
                Char::isLowerCase, Char::isUpperCase, Char::isDigit, Char::isWhitespace, { c: Char -> !c.isLetterOrDigit() && !c.isWhitespace() },
            ).count(password::any)
            return when {
                password.length >= 20 || (password.length >= 14 && kinds >= 3) -> PasswordStrength(3, "Strong", "Hard to guess. Make sure you can remember it.")
                kinds >= 2 -> PasswordStrength(2, "Good", "Longer is stronger. Another word would help.")
                else -> PasswordStrength(1, "Weak", "Easy to guess. Add another word or two.")
            }
        }
    }
}
