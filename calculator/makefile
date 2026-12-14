# ----------------------------
# Makefile Options
# ----------------------------

NAME = WEBCALC
ICON = icon.png
DESCRIPTION = "Web browser over USB serial"
COMPRESSED = NO

BRIDGE ?= your-project.web.app
CFLAGS = -Wall -Wextra -Oz -DBRIDGE_HOST=$(BRIDGE)
CXXFLAGS = -Wall -Wextra -Oz

# ----------------------------

include $(shell cedev-config --makefile)
