"""Resolve channel check policy independently of the playlist cron."""

from zoneinfo import ZoneInfo

from channel.models import Channel
from common.src.env_settings import EnvironmentSettings
from django.db import transaction
from django.db.models import Case, F, Subquery, Value, When
from django.db.models.functions import Coalesce
from django.utils import timezone
from download.src.channel_schedule import next_fixed_check
from task.models import CustomPeriodicTask
from task.src.config_schedule import CrontabValidator

CHANNEL_CHECKS = "channel_checks"


def scheduler_zone():
    return ZoneInfo(EnvironmentSettings.TZ)


def _global_schedule():
    return CustomPeriodicTask.objects.filter(name=CHANNEL_CHECKS).values_list(
        "schedule", flat=True
    )


def global_policy():
    return _global_schedule().first() or "auto"


def effective_policy_expression():
    return Case(
        When(
            check_policy="inherit",
            then=Coalesce(Subquery(_global_schedule()), Value("auto")),
        ),
        default=F("check_policy"),
    )


def validate_policy(value, *, channel):
    if not isinstance(value, str) or not value.strip() or len(value) > 128:
        raise ValueError("Enter a valid schedule.")
    value = value.strip()
    if channel and value == "inherit":
        return value
    CrontabValidator().validate_cron(value, policy=True)
    return value


def next_check(policy, at):
    return (
        None
        if policy in ("auto", "off")
        else next_fixed_check(policy, at.astimezone(scheduler_zone()))
    )


def lock_global_policy():
    default, _ = CustomPeriodicTask.objects.select_for_update().get_or_create(
        name=CHANNEL_CHECKS, defaults={"schedule": "auto"}
    )
    return default


@transaction.atomic
def save_policy(policy, channel_id=None):
    # Serialize global changes and inheritance edits. Channel check results
    # use a compare-and-set so an in-flight scan cannot restore an old plan.
    default = lock_global_policy()
    if channel_id is None:
        if default.schedule != policy:
            default.schedule = policy
            default.save(update_fields=["schedule"])
            Channel.objects.filter(check_policy="inherit").update(
                next_subscription_check=next_check(policy, timezone.now()),
                subscription_schedule={},
                check_generation=F("check_generation") + 1,
            )
        return
    channel = Channel.objects.select_for_update().get(pk=channel_id)
    if channel.check_policy != policy:
        channel.check_policy = policy
        channel.next_subscription_check = next_check(
            default.schedule if policy == "inherit" else policy, timezone.now()
        )
        channel.subscription_schedule = {}
        channel.check_generation += 1
        channel.save(
            update_fields=[
                "check_policy",
                "next_subscription_check",
                "subscription_schedule",
                "check_generation",
            ]
        )


def describe_policy(channel=None):
    zone = scheduler_zone()
    if channel is None:
        return {"schedule": global_policy(), "timezone": zone.key}
    inherited = channel.check_policy == "inherit"
    policy = channel.effective_check_policy
    due = channel.next_subscription_check if channel.subscribed else None
    return {
        "schedule": channel.check_policy,
        "effective": policy,
        "source": "global" if inherited else "channel",
        "subscribed": channel.subscribed,
        "next_due": (
            due.astimezone(zone).isoformat()
            if due and policy != "off"
            else None
        ),
        "last_check": (
            channel.subscription_schedule.get("last_check")
            if channel.subscribed and policy != "off"
            else None
        ),
        "reason": (
            channel.subscription_schedule.get("reason")
            if due and policy == "auto"
            else None
        ),
        "timezone": zone.key,
    }
