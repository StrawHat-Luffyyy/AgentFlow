-- web_sessions.id held the session cookie itself, so anyone who could read the table or a
-- backup of it could sign in as its users. It now holds the cookie's SHA-256 in hex.
-- Converting in place keeps everyone signed in.

UPDATE web_sessions SET id = encode(sha256(convert_to(id, 'UTF8')), 'hex');
