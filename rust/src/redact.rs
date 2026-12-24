//! Hides likely secret values in text before it is sent to an AI app.
//!
//! Source code is an expression language: in `password = req.body.password` nothing is
//! secret, and hiding it makes the AI report problems that are not there. So in code files
//! only quoted values are hidden. Everywhere else (config, notes, logs, shell output) a
//! value is usually written without quotes, so the rest of the line is hidden.

use std::{borrow::Cow, path::Path, sync::LazyLock};

use regex::{Captures, Regex};

const HIDDEN: &str = "[REDACTED_SECRET]";

/// Files where a secret has to be a quoted string to be valid.
const CODE_EXTENSIONS: &[&str] = &[
    "astro", "c", "cc", "cpp", "cs", "css", "cts", "dart", "ex", "exs", "go", "graphql", "h",
    "hpp", "htm", "html", "ipynb", "java", "js", "json", "jsonc", "jsx", "kt", "kts", "less",
    "lua", "mjs", "cjs", "mts", "php", "prisma", "py", "rb", "rs", "sass", "scala", "scss", "sql",
    "svelte", "swift", "ts", "tsx", "vue",
];

const MARKER: &str = r"(?:api[_-]?key|(?:access|refresh|auth|bearer|session)[_-]?token|secret|passw(?:or)?d|passphrase|pwd|private[_-]?key|_pass\b)";

fn re(pattern: &str) -> Regex {
    Regex::new(&pattern.replace("MARKER", MARKER)).expect("valid pattern")
}

macro_rules! pattern {
    ($name:ident, $pattern:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| re($pattern));
    };
}

pattern!(MARKER_WORD, r"(?i)MARKER");
pattern!(OPENAI, r"\bsk-[A-Za-z0-9_-]{16,}");
pattern!(
    KNOWN_TOKEN,
    r"\b(?:gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)"
);
pattern!(BEARER, r"(?i)\b(bearer\s+)([A-Za-z0-9._~+/=-]{8,})");
pattern!(BEARER_REST, r"(?i)\b(bearer\s+)(\S.*)$");
pattern!(URL_LOGIN, r#"(?i)\b([a-z][a-z0-9+.-]*://[^\s:/@"'`]*:)([^\s@/"'`]+)@"#);
pattern!(KEY_BEGIN, r"-----BEGIN [A-Z ]*PRIVATE KEY-----");
pattern!(KEY_END, r"-----END [A-Z ]*PRIVATE KEY-----");
pattern!(KEY_BODY, r#"^[\s"'`+*#/-]*(?:[A-Za-z0-9+/=]{16,}|[A-Za-z-]+: .+|[A-Za-z0-9+/]+={0,2})?(?:\\[nr])*[\s"'`,;+\\]*$"#);

// Config, notes, logs, shell output.
pattern!(TEXT_VALUE, r"(?i)^(.*?MARKER[^=:]*[=:]\s*)(\S.*)$");
pattern!(FLAG_VALUE, r"(?i)(--?[\w-]*MARKER\s+)([^\s-]\S*)");
pattern!(XML_VALUE, r#"(?i)(MARKER[^<>=:]*>)([^<\s][^<]*)"#);
// ["--api-key", "value"], in any kind of file.
pattern!(FLAG_ITEM, r#"(?i)(["']--?[\w-]*MARKER[\w-]*["']\s*,\s*["'])([^"']+)"#);
pattern!(REFERENCE, r"^(?:\$\{\{[^}]*\}\}|\$\{\w+\}|\$[A-Za-z_]+|\$[A-Z_][A-Z0-9_]*|\$env:\w+|%\w+%|<[\w -]+>)[,;]?$");

// Source code. These look at the code before a quoted string.
pattern!(AFTER_MARKER_VALUE, r#"^[\w.-]*(?:["'`\])?!\s]*$|[^=:]*[=:])"#);
pattern!(AFTER_MARKER_CALL, r"^\w*!?\s*[({]");
pattern!(YES_NO_NAME, r"(?:\b|_)(?:is|has|show|hide|needs|requires|should)_?$");
pattern!(PAIR, r#"(?i)\(\s*["'`][\w.-]*MARKER[\w.-]*["'`]\s*,\s*$"#);
pattern!(DIRECT_KEY, r#"([\w$-]+)["'`]?\s*(:|:?={1,3})\s*$"#);
pattern!(OWN_VALUE, r#"^[\w.-]*["'`\])]*\s*[?!]?\s*(?::=|={1,3}|:)"#);
// jwt.sign(payload, "key"), createHmac("sha256", "key")
pattern!(SIGNING_CALL, r"(?i)\b(?:(?:jwt|jws|jsonwebtoken)\w*\.\w+|sign|verify|createhmac|scrypt\w*|pbkdf2\w*)\s*\([^)]*,\s*$");
pattern!(SIGNING_NAME, r"(?i)\b(?:jwt|jws|jsonwebtoken|sign|verify|createhmac|scrypt|pbkdf2)");
pattern!(ALGORITHM, r"(?i)^(?:[hrep]s\d{3}|eddsa|md5|sha-?\d+(?:-\d+)?|hex|base64|base64url|utf-?8)$");
pattern!(DESCRIBING_KEY, r"(?i)^(?:type|format|alg|algorithms?|encoding)$");
pattern!(PASSED_ON, r"^\w*\s*[,)]");
pattern!(TYPE_CHECK, r"\btypeof\b[^=]*[!=]==?\s*$");
pattern!(NAME_IN_ATTRIBUTE, r#"^[\w.-]*["'`]\s*[^\s:=\],)]"#);
pattern!(VALUE_KEY, r"(?i)^(?:default\w*|val|value|initial\w*|fallback|plain\w*|text|raw|pass|pw)$");
pattern!(LOOKUP, r#"(?i)(?:[\w)\]]\[|(?:env|environ|var|config|get|header|headers|require|field|getitem|formdata|param|params|input)\w*\()\s*$"#);
pattern!(IMPORT, r"(?:\bfrom|\bimport)\s+$");
pattern!(NAME, r"^@?[A-Za-z_][A-Za-z_./@-]*$");
pattern!(PLACEHOLDER, r"^(?:[^A-Za-z0-9]*|\$\{[^{}]*\}|\{\w*\}|\{\{[^{}]*\}\}|[%$:@][A-Za-z_]{1,40}|[$:]\d{1,2}|<[\w -]+>)$");
pattern!(INNER_VALUE, r#"(?i)(MARKER\\?["']?\s*[=:]\s*\\?["']?)([^\s;&"'`,)}\\]+)"#);
// Catches quotes inside raw strings, which the quote scanner cannot follow.
pattern!(QUOTED_VALUE, r#"(?i)(MARKER\w*\\?["']?\s*(?::|:?=)\s*\\?["'])([^"'\\]+)"#);
pattern!(NUMBER_VALUE, r#"(?i)(MARKER["']?\s*[:=]\s*)(\d{4,})\b"#);
pattern!(COMMENT_VALUE, r"(?i)^(.*?MARKER[^=:]*[=:]\s*)(\S.*)$");

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Code { slash: bool, hash: bool, dash: bool, char_quote: bool, markup: bool },
    Text,
}

/// Redacts line by line, so line numbers never change.
pub struct Redactor {
    kind: Kind,
    in_private_key: bool,
}

impl Redactor {
    /// For text of unknown origin, such as logs and command output.
    pub fn for_text() -> Self {
        Self { kind: Kind::Text, in_private_key: false }
    }

    pub fn for_path(path: &Path) -> Self {
        let ext = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let ext = ext.as_str();
        if !CODE_EXTENSIONS.contains(&ext) {
            return Self::for_text();
        }
        let hash = matches!(ext, "py" | "rb" | "ex" | "exs" | "graphql");
        let dash = matches!(ext, "sql" | "lua");
        Self {
            kind: Kind::Code {
                slash: !hash && !dash && !matches!(ext, "json" | "ipynb"),
                hash: hash || ext == "php",
                dash,
                // In Rust a single quote also starts a lifetime.
                char_quote: ext != "rs",
                markup: matches!(ext, "astro" | "htm" | "html" | "jsx" | "svelte" | "tsx" | "vue"),
            },
            in_private_key: false,
        }
    }

    pub fn redact(&mut self, input: &str) -> String {
        let mut output = String::with_capacity(input.len());
        for line in input.lines() {
            output.push_str(&self.redact_line(line));
            output.push('\n');
        }
        if !input.ends_with('\n') {
            output.pop();
        }
        output
    }

    pub fn redact_line(&mut self, line: &str) -> String {
        if self.in_private_key {
            if let Some(end) = KEY_END.find(line) {
                self.in_private_key = false;
                return format!("[REDACTED_PRIVATE_KEY]{}", &line[end.end()..]);
            }
            if KEY_BODY.is_match(line) {
                return "[REDACTED_PRIVATE_KEY]".into();
            }
            // Not a key after all, only code that mentions the header.
            self.in_private_key = false;
        }
        let mut line = Cow::Borrowed(line);
        if let Some(begin) = KEY_BEGIN.find(&line) {
            let (head, rest) = (&line[..begin.end()], &line[begin.end()..]);
            let redacted = match KEY_END.find(rest) {
                Some(end) => format!("{head}[REDACTED_PRIVATE_KEY]{}", &rest[end.start()..]),
                None => {
                    self.in_private_key = true;
                    let body = rest.trim_matches(|c: char| !c.is_ascii_alphanumeric());
                    if body.len() >= 16 { format!("{head}[REDACTED_PRIVATE_KEY]") } else { line.to_string() }
                }
            };
            line = Cow::Owned(redacted);
        }
        let line = redact_known_formats(&line);
        match self.kind {
            Kind::Text => redact_text_line(&line),
            Kind::Code { .. } => redact_code_line(&line, self.kind),
        }
    }
}

fn redact_known_formats(line: &str) -> String {
    let line = OPENAI.replace_all(line, "[REDACTED_OPENAI_KEY]");
    let line = KNOWN_TOKEN.replace_all(&line, "[REDACTED_TOKEN]");
    let line = BEARER.replace_all(&line, "${1}[REDACTED_TOKEN]");
    let line = FLAG_ITEM.replace_all(&line, format!("${{1}}{HIDDEN}"));
    URL_LOGIN
        .replace_all(&line, |found: &Captures| {
            if found[2].starts_with(['$', '{', '%', '<', '[']) {
                found[0].to_string()
            } else {
                format!("{}{HIDDEN}@", &found[1])
            }
        })
        .into_owned()
}

fn redact_text_line(line: &str) -> String {
    let line = BEARER_REST.replace(line, "${1}[REDACTED_TOKEN]");
    let line = FLAG_VALUE.replace_all(&line, format!("${{1}}{HIDDEN}"));
    let line = XML_VALUE.replace_all(&line, format!("${{1}}{HIDDEN}"));
    match TEXT_VALUE.captures(&line) {
        Some(found) if !is_hidden_or_reference(&found[2]) => format!("{}{HIDDEN}", &found[1]),
        _ => line.into_owned(),
    }
}

fn is_hidden_or_reference(value: &str) -> bool {
    let value = value.trim().trim_matches(['"', '\'']);
    value.is_empty() || value == HIDDEN || REFERENCE.is_match(value)
}

fn redact_code_line(line: &str, kind: Kind) -> String {
    let Kind::Code { slash, hash, dash, char_quote, markup } = kind else {
        return line.to_string();
    };
    if !MARKER_WORD.is_match(line) && !SIGNING_NAME.is_match(line) {
        return line.to_string();
    }
    let mut out = String::with_capacity(line.len());
    // The code so far, with the content of quoted strings left out unless it is a plain name.
    let mut before = String::with_capacity(line.len());
    let mut rest = line;
    if slash && rest.trim_start().starts_with('*') {
        return redact_comment(rest);
    }
    while let Some(c) = rest.chars().next() {
        if (slash && (rest.starts_with("//") || rest.starts_with("/*")))
            || rest.starts_with("<!--")
            || (hash && c == '#')
            || (dash && rest.starts_with("--"))
        {
            out.push_str(&redact_comment(rest));
            return redact_direct_values(&out);
        }
        if c == '"' || c == '`' || (c == '\'' && char_quote) {
            let (content, closed) = quoted(&rest[1..], c);
            out.push(c);
            before.push(c);
            let is_key = rest[1 + content.len()..].trim_start_matches(c).trim_start().starts_with(':')
                && before[..before.len() - 1].trim_end().ends_with(['{', ',']);
            if !is_key && is_secret_value(&before, content) {
                out.push_str(HIDDEN);
                before.push('_');
            } else {
                out.push_str(&redact_inner(content));
                before.push_str(if NAME.is_match(content) { content } else { "_" });
            }
            rest = &rest[1 + content.len()..];
            if closed {
                out.push(c);
                before.push(c);
                rest = &rest[1..];
            }
            continue;
        }
        out.push(c);
        before.push(c);
        rest = &rest[c.len_utf8()..];
    }
    let out = redact_direct_values(&out);
    // Visible text: <p>Password: hunter2</p>
    if markup && line.trim_start().starts_with('<') {
        return redact_inner(&out).into_owned();
    }
    out
}

/// The content up to the closing quote, and whether there is one on this line.
fn quoted(text: &str, quote: char) -> (&str, bool) {
    let mut escaped = false;
    for (index, c) in text.char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c == quote {
            return (&text[..index], true);
        }
    }
    (text, false)
}

/// `before` is the code in front of the string, including its opening quote.
fn is_secret_value(before: &str, content: &str) -> bool {
    if PLACEHOLDER.is_match(content) || content.starts_with("[REDACTED_") {
        return false;
    }
    let before = &before[..before.len() - 1];
    if PAIR.is_match(before) {
        return true;
    }
    if SIGNING_CALL.is_match(before) {
        return !ALGORITHM.is_match(content);
    }
    // The name of a secret is not the secret: process.env["DB_PASSWORD"].
    if NAME.is_match(content) && (LOOKUP.is_match(before) || IMPORT.is_match(before)) {
        return false;
    }
    if TYPE_CHECK.is_match(before) {
        return false;
    }
    MARKER_WORD
        .find_iter(before)
        .filter(|marker| !YES_NO_NAME.is_match(&before[..marker.start()]))
        .any(|marker| gives_value_to(before, &before[marker.end()..]))
}

/// Whether the string after `before` is the value of the secret name that `between` follows.
fn gives_value_to(before: &str, between: &str) -> bool {
    if !AFTER_MARKER_VALUE.is_match(between) && !AFTER_MARKER_CALL.is_match(between) {
        return false;
    }
    // { password: hash, role: "admin" } and <input type="password" name="pw">:
    // the string belongs to another key.
    if let Some(found) = DIRECT_KEY.captures(before) {
        let key = &found[1];
        let is_property = &found[2] == ":";
        let another_key = !MARKER_WORD.is_match(key) && !VALUE_KEY.is_match(key);
        let is_choice = between.contains(" ? ");
        if another_key
            && !is_choice
            && (DESCRIBING_KEY.is_match(key)
                || own_value_ended(between)
                || NAME_IN_ATTRIBUTE.is_match(between)
                || (is_property && PASSED_ON.is_match(between)))
        {
            return false;
        }
    }
    true
}

/// Whether the secret's own value is complete, so the string belongs to something after it.
/// In `secrets = { db: "x" }` it is not: the string is inside the value.
fn own_value_ended(between: &str) -> bool {
    let Some(operator) = OWN_VALUE.find(between) else {
        return false;
    };
    let value = &between[operator.end()..];
    let mut depth = 0;
    for (index, c) in value.char_indices() {
        match c {
            '{' | '[' | '(' => depth += 1,
            '}' | ']' | ')' if depth == 0 => return true,
            '}' | ']' | ')' => depth -= 1,
            ',' | ';' if depth == 0 => return true,
            _ if depth == 0 && (value[index..].starts_with("&&") || value[index..].starts_with("||")) => return true,
            _ => {}
        }
    }
    false
}

/// Connection strings and embedded config: "Server=db;Password=hunter2".
fn redact_inner(content: &str) -> Cow<'_, str> {
    INNER_VALUE.replace_all(content, |found: &Captures| {
        if found[2].starts_with(['$', '{', '%', '?', ':', '@', '<', '[', '=']) {
            found[0].to_string()
        } else {
            format!("{}{HIDDEN}", &found[1])
        }
    })
}

/// Values that are visible without knowing where strings start and end.
fn redact_direct_values(line: &str) -> String {
    let line = QUOTED_VALUE.replace_all(line, |found: &Captures| {
        if PLACEHOLDER.is_match(&found[2]) || found[2].starts_with("[REDACTED_") {
            found[0].to_string()
        } else {
            format!("{}{HIDDEN}", &found[1])
        }
    });
    NUMBER_VALUE.replace_all(&line, format!("${{1}}{HIDDEN}")).into_owned()
}

fn redact_comment(comment: &str) -> String {
    match COMMENT_VALUE.captures(comment) {
        Some(found) if !is_hidden_or_reference(&found[2]) => format!("{}{HIDDEN}", &found[1]),
        _ => comment.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(ext: &str, line: &str) -> String {
        Redactor::for_path(Path::new(&format!("file.{ext}"))).redact(line)
    }

    fn text(line: &str) -> String {
        Redactor::for_text().redact(line)
    }

    #[test]
    fn code_without_secrets_is_unchanged() {
        for (ext, line) in [
            ("js", "const { email, password } = req.body;"),
            ("js", "if (user.password === password) {"),
            ("js", "if (user.password = password) {"),
            ("js", r#"  res.status(200).json({ ok: false, error: "wrong password" });"#),
            ("js", "const hash = await bcrypt.hash(password, 10);"),
            ("js", r#"const secret = process.env["JWT_SECRET"];"#),
            ("js", "const secret = process.env.JWT_SECRET;"),
            ("js", r#"const password = formData.get("password");"#),
            ("js", r#"const user = { password: hash, role: "admin" };"#),
            ("js", r#"res.cookie("session", token, { secret: key, sameSite: "none" });"#),
            ("js", r#"db.query("SELECT * FROM users WHERE password = '" + password + "'");"#),
            ("js", "db.query(`SELECT * FROM users WHERE password = '${password}'`);"),
            ("js", r#"const isSecret = ["password", "salt"].includes(name);"#),
            ("js", "if (typeof options.privateKey === 'string') {"),
            ("js", r#"await post(url, accessToken, { method: "tools/list" });"#),
            ("js", r#"const token = jwt.sign(payload, process.env.JWT_KEY, { algorithm: "HS256" });"#),
            ("js", r#"const mac = crypto.createHmac("sha256", key).update(body).digest("hex");"#),
            ("js", r#"password: { type: "string", minLength: 8 },"#),
            ("tsx", "<p>Password: {password}</p>"),
            ("html", r#"<label for="password">Password: </label>"#),
            ("sql", "UPDATE users SET password = @password WHERE id = $1;"),
            ("js", r#"const showPassword = mode === "edit";"#),
            ("js", r#"import { hashPassword } from "./password";"#),
            ("js", r#"headers.Authorization = "Bearer " + accessToken;"#),
            ("js", r#"const id = "task-list-item-component-name";"#),
            ("ts", "  password: string;"),
            ("ts", "const PASSWORD_MIN_LENGTH = 1000;"),
            ("ts", "// TODO: check the password"),
            ("tsx", r#"<input type="password" name="pw" placeholder="Your password" />"#),
            ("html", r#"<input type="password" name="pw" autocomplete="off">"#),
            ("py", r#"password = os.getenv("DB_PASSWORD")"#),
            ("py", r#"password = request.form["password"]"#),
            ("py", r#"cur.execute("SELECT 1 WHERE password = %s", (password,))"#),
            ("rs", "fn check(password: &'static str) -> bool {"),
            ("rs", r#"let password = env::var("DB_PASSWORD")?;"#),
            ("go", r#"password := os.Getenv("DB_PASSWORD")"#),
            ("sql", "SELECT id, password FROM users;"),
            ("json", r#""passwordless": true,"#),
        ] {
            assert_eq!(code(ext, line), line, "{ext}");
        }
    }

    #[test]
    fn secrets_in_code_are_hidden() {
        for (ext, line) in [
            ("js", r#"const password = "hunter2";"#),
            ("js", "const password = 'hunter2';"),
            ("js", "const password = `hunter2`;"),
            ("js", r#"const password = process.env.PW || "hunter2";"#),
            ("js", r#"const password = isProd ? other : "hunter2";"#),
            ("js", r#"if (password === "hunter2") {"#),
            ("js", r#"const c = { user: "sa", password: "hunter2" };"#),
            ("js", r#"headers["x-api-key"] = "hunter2";"#),
            ("js", r#"headers.set("x-api-key", "hunter2");"#),
            ("js", r#"const ok = setPassword("hunter2");"#),
            ("js", "const password = `${prefix}-hunter2`;"),
            ("js", "// password: hunter2"),
            ("js", " * password = hunter2"),
            ("js", "const apiKey = \"hunter2\";"),
            ("js", r#"const db = "Server=x;User=sa;Password=hunter2;";"#),
            ("js", r#"const db = "postgres://app:hunter2@db.local/app";"#),
            ("js", r#"const body = "{\"password\":\"hunter2\"}";"#),
            ("js", r#"const secrets = { db: "hunter2" };"#),
            ("js", r#"const token = jwt.sign(payload, "hunter2");"#),
            ("js", r#"jwt.verify(token, "hunter2", { algorithms: ["HS256"] });"#),
            ("js", r#"const DB_PASS = "hunter2";"#),
            ("js", r#"const password = "@hunter2";"#),
            ("json", r#"  "args": ["--api-key", "hunter2"],"#),
            ("html", "<p>Password: hunter2</p>"),
            ("tsx", "  <p>Password: hunter2</p>"),
            ("py", r#"SECRETS = {"db": "hunter2"}"#),
            ("py", r#"token = jwt.encode(payload, "hunter2", algorithm="HS256")"#),
            ("ts", r#"const password: string = "hunter2";"#),
            ("ts", r#"const password: string | null = "hunter2";"#),
            ("tsx", r#"<input type="password" value="hunter2" />"#),
            ("py", r#"password = "hunter2""#),
            ("py", r#"password: str = "hunter2""#),
            ("py", r#"password = Field(default="hunter2")"#),
            ("py", r#"password = os.getenv("DB_PASSWORD", "hunter2")"#),
            ("py", r#"password = """hunter2""""#),
            ("py", "# password: hunter2"),
            ("rs", r#"let vars = [("DB_SECRET", "hunter2")];"#),
            ("rs", r#"let password: &str = "hunter2";"#),
            ("rs", r#"let password: &'static str = "hunter2";"#),
            ("rs", r#"let password = String::from("hunter2");"#),
            ("rs", r#"let password = Password::new("hunter2");"#),
            ("rs", r##"let body = r#"{"password": "hunter2"}"#;"##),
            ("go", r#"password, user := "hunter2", "admin""#),
            ("go", r#"user, password := "admin", "hunter2""#),
            ("cs", r#"private const string Password = "hunter2";"#),
            ("java", r#"config.setPassword("hunter2");"#),
            ("php", r#"$password = 'hunter2';"#),
            ("php", r#"define('DB_PASSWORD', 'hunter2');"#),
            ("sql", "CREATE ROLE app PASSWORD 'hunter2';"),
            ("json", r#"  "password": "hunter2","#),
            ("json", r#"  "db": { "password": "hunter2", "port": 5432 }"#),
        ] {
            let hidden = code(ext, line);
            assert!(!hidden.contains("hunter2"), "{ext}: {line} -> {hidden}");
        }
        assert!(!code("json", r#""password": 12345678"#).contains("1234"));
    }

    #[test]
    fn only_the_value_is_hidden_in_code() {
        assert_eq!(
            code("js", r#"connect({ password: "hunter2", role: "admin" }); // go"#),
            r#"connect({ password: "[REDACTED_SECRET]", role: "admin" }); // go"#
        );
    }

    #[test]
    fn keys_inside_a_group_of_secrets_stay_visible() {
        assert_eq!(
            code("py", r#"SECRETS = {"db": "hunter2", "mail": "hunter3"}"#),
            r#"SECRETS = {"db": "[REDACTED_SECRET]", "mail": "[REDACTED_SECRET]"}"#
        );
    }

    #[test]
    fn odd_input_does_not_panic() {
        for line in ["", "\"", "password = \"", "password = \"\\", "пароль password = \"şifrə🔑\"; // ü", "secret:", "`password`"] {
            for ext in ["js", "rs", "py", "html", "yml", "sql"] {
                code(ext, line);
            }
        }
    }

    #[test]
    fn unquoted_secrets_in_other_text_are_hidden() {
        for line in [
            "PASSWORD=hunter2",
            "password: hunter2",
            "password = hunter two is hunter2",
            "export DB_PASSWORD=hunter2",
            "  - secret: hunter2",
            "hello password=hunter2 and more",
            "mysql --password hunter2",
            "password: $hunter2",
            r#"args: ["--password", "hunter2"]"#,
            r#"<property name="connection.password">hunter2</property>"#,
            "<DbPassword>hunter2</DbPassword>",
            "Authorization: bearer hunter2",
            "url: postgres://app:hunter2@db/app",
        ] {
            assert!(!text(line).contains("hunter2"), "{line} -> {}", text(line));
        }
        assert!(!Redactor::for_path(Path::new("app.yml")).redact("password: hunter2").contains("hunter2"));
        assert!(!Redactor::for_path(Path::new("Dockerfile")).redact("ENV PASSWORD=hunter2").contains("hunter2"));
    }

    #[test]
    fn ordinary_text_is_unchanged() {
        for line in [
            "- **Issue:** the code compares a plaintext password",
            "password: ${{ secrets.DB_PASSWORD }}",
            "PASSWORD=${DB_PASSWORD}",
            "password:",
            "Open the task-list and the disk-usage-report-for-december page",
        ] {
            assert_eq!(text(line), line);
        }
    }

    #[test]
    fn known_token_formats_are_hidden_everywhere() {
        // Built from parts so secret scanners do not flag this file.
        let long = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
        for token in [
            format!("sk-proj-{long}"),
            format!("ghp_{long}"),
            format!("github_pat_{long}"),
            format!("xoxb-{long}"),
            format!("AKIA{}", "ABCDEFGHIJ234567"),
            format!("eyJ{long}.eyJ{long}.{long}"),
            format!("Bearer {long}"),
            format!("bearer {long}"),
        ] {
            let line = format!("call(\"{token}\")");
            assert!(!code("js", &line).contains(long) && !code("js", &line).contains("ABCDEFGHIJ"), "{token}");
            assert!(!text(&line).contains(long) && !text(&line).contains("ABCDEFGHIJ"), "{token}");
        }
    }

    #[test]
    fn private_keys_are_hidden_and_line_numbers_stay() {
        let body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
        let begin = format!("-----BEGIN {} KEY-----", "PRIVATE");
        let end = format!("-----END {} KEY-----", "PRIVATE");
        let input = format!("a\n{begin}\n{body}\nqQ==\n{end}\nb");
        for output in [text(&input), code("js", &input)] {
            assert!(!output.contains(body) && !output.contains("qQ=="));
            assert_eq!(output.lines().count(), input.lines().count());
            assert!(output.ends_with("\nb"));
        }
        assert!(!code("js", &format!("const k = \"{begin}\\n{body}\\n{end}\";")).contains(body));
        // Code that only looks for the header must not hide the rest of the file.
        let check = format!("if (text.includes(\"{begin}\")) {{\n  return reject(text, reason);\n}}");
        assert_eq!(code("js", &check), check);
    }
}
