"""appsettings erializers"""

# pylint: disable=abstract-method

from channel.serializers import RollingWindowSizeField
from channel.src.presets import PRESETS
from common.serializers import ValidateUnknownFieldsMixin
from rest_framework import serializers


class BackupFileSerializer(serializers.Serializer):
    """serialize backup file"""

    filename = serializers.CharField()
    file_path = serializers.CharField()
    file_size = serializers.IntegerField()
    timestamp = serializers.CharField()
    reason = serializers.CharField()


class AppConfigSubSerializer(
    ValidateUnknownFieldsMixin, serializers.Serializer
):
    """serialize app config subscriptions"""

    channel_size = serializers.IntegerField(required=False, allow_null=True)
    live_channel_size = serializers.IntegerField(
        required=False, allow_null=True
    )
    shorts_channel_size = serializers.IntegerField(
        required=False, allow_null=True
    )
    auto_start = serializers.BooleanField(required=False)
    podcast_detection = serializers.BooleanField(default=False)
    default_preset = serializers.ChoiceField(choices=PRESETS, required=False)
    default_keep_latest = RollingWindowSizeField(required=False)


class AppConfigDownloadsSerializer(
    ValidateUnknownFieldsMixin, serializers.Serializer
):
    """serialize app config downloads config"""

    limit_speed = serializers.IntegerField(allow_null=True)
    sleep_interval = serializers.IntegerField(allow_null=True)
    format = serializers.CharField(allow_null=True)
    format_sort = serializers.CharField(allow_null=True)
    subtitle = serializers.CharField(allow_null=True)
    subtitle_source = serializers.ChoiceField(
        choices=["auto", "user"], allow_null=True
    )
    subtitle_index = serializers.BooleanField()
    cookie_import = serializers.BooleanField()
    pot_provider_url = serializers.CharField(allow_null=True)
    throttledratelimit = serializers.IntegerField(allow_null=True)
    integrate_sponsorblock = serializers.BooleanField()


class AppConfigAppSerializer(
    ValidateUnknownFieldsMixin, serializers.Serializer
):
    """serialize app config"""

    enable_cast = serializers.BooleanField()


class AppConfigSerializer(ValidateUnknownFieldsMixin, serializers.Serializer):
    """serialize appconfig"""

    subscriptions = AppConfigSubSerializer(required=False)
    downloads = AppConfigDownloadsSerializer(required=False)
    application = AppConfigAppSerializer(required=False)


class CookieValidationSerializer(serializers.Serializer):
    """serialize cookie validation response"""

    cookie_enabled = serializers.BooleanField()
    status = serializers.BooleanField(required=False)
    validated = serializers.IntegerField(required=False)
    validated_str = serializers.CharField(required=False)


class CookieUpdateSerializer(serializers.Serializer):
    """serialize cookie to update"""

    cookie = serializers.CharField()
    sync = serializers.BooleanField(required=False, default=False)


class RescanFileSystemConfig(serializers.Serializer):
    """serialize rescan filesystem config"""

    ignore_error = serializers.BooleanField()


class ManualImportConfig(serializers.Serializer):
    """serialize for manual import task"""

    ignore_error = serializers.BooleanField()


class TokenResponseSerializer(serializers.Serializer):
    """serialize token response"""

    token = serializers.CharField(allow_null=True)
