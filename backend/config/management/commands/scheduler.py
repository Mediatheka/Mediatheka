"""Deprecated alias for worker; scheduling runs in same PG worker."""

from config.management.commands.worker import Command

__all__ = ["Command"]
