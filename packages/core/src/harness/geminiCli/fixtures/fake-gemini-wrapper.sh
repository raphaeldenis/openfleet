#!/bin/sh
# The `gemini` of every fake: createFakeGemini links to this file from a fake directory and writes `launch.sh` beside the link.
# A new executable costs a first-launch check by the operating system, so the tests run this one file and only source what differs.
. "${0%/*}/launch.sh"
