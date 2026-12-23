#!/bin/sh
# Fails if an API key or private data is staged (default) or anywhere in git history (--history).
# Prints only the reason, never the key itself.
cd "$(git rev-parse --show-toplevel)" || exit 1

if [ "$1" = "--history" ]; then
  content() { git log --all -p --no-color --no-ext-diff --text; }
  files() { git log --all --name-only --format=; }
else
  # The author line is included because it is published with the commit.
  content() { git var GIT_AUTHOR_IDENT; git diff --cached --no-color --no-ext-diff --text; }
  files() { git diff --cached --name-only --diff-filter=ACMR; }
fi

fail=0

if files | grep -E '(^|/)\.env($|\.)' | grep -qv '\.env\.example$'; then
  echo "BLOCKED: a .env file is included"; fail=1
fi

# Known key formats: Anthropic, ElevenLabs/OpenAI style, private key blocks.
if content | grep -Eq 'sk-ant-[A-Za-z0-9_-]{10,}|sk[_-][A-Za-z0-9_-]{24,}|BEGIN [A-Z ]*PRIVATE KEY'; then
  echo "BLOCKED: text that looks like an API key"; fail=1
fi

# The exact key values, whatever their format. .env may refer to shell variables,
# so it is loaded by the shell rather than parsed as text.
if [ -f .env ]; then . ./.env; fi
link_code=""
if [ -f logs/demo-link.txt ]; then link_code=$(sed -n 's/.*[?&]k=\([^&]*\).*/\1/p' logs/demo-link.txt); fi
for value in "$ANTHROPIC_API_KEY" "$ELEVENLABS_API_KEY" "$ACCESS_CODE" "$link_code"; do
  [ ${#value} -ge 8 ] || continue
  if content | grep -Fq -e "$value"; then
    echo "BLOCKED: the value of a configured key"; fail=1
  fi
done

# Personal data and private names: one pattern per line in a local, ignored file.
if [ -s .private-words ] && content | grep -Eiq -f .private-words; then
  echo "BLOCKED: a word listed in .private-words"; fail=1
fi

[ $fail -eq 0 ] && echo "No secrets found"
exit $fail
