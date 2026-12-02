"""channel serializers"""

# pylint: disable=abstract-method

import re

from channel.src.presets import KEEP_LATEST, PRESETS
from common.serializers import PaginationSerializer, ValidateUnknownFieldsMixin
from rest_framework import serializers
from video.src.constants import VideoTypeEnum


class RollingWindowSizeField(serializers.IntegerField):
    """Do not coerce JSON booleans, strings or floating-point numbers."""

    def to_internal_value(self, data):
        if type(data) is not int or not 1 <= data <= 2147483647:
            raise serializers.ValidationError(
                "Must be an integer from 1 to 2147483647 or null."
            )
        return data


class ChannelPresetSerializer(serializers.Serializer):
    """optional preset to apply; `keep_latest` only goes with keep_latest"""

    preset = serializers.ChoiceField(choices=PRESETS, required=False)
    keep_latest = RollingWindowSizeField(required=False)

    def validate(self, attrs):
        if "keep_latest" in attrs and attrs.get("preset") != KEEP_LATEST:
            raise serializers.ValidationError(
                {"keep_latest": "Only valid with preset keep_latest."}
            )
        return attrs


class ChannelOverwriteSerializer(
    ValidateUnknownFieldsMixin, serializers.Serializer
):
    """serialize channel overwrites"""

    auto_ignore_filter = serializers.CharField(
        required=False,
        allow_null=True,
        allow_blank=True,
        trim_whitespace=False,
    )
    rolling_window_size = RollingWindowSizeField(
        required=False, allow_null=True, min_value=1, max_value=2147483647
    )
    download_format = serializers.CharField(required=False, allow_null=True)
    index_playlists = serializers.BooleanField(required=False, allow_null=True)
    integrate_sponsorblock = serializers.BooleanField(
        required=False, allow_null=True
    )
    subscriptions_channel_size = serializers.IntegerField(
        required=False, allow_null=True
    )
    subscriptions_live_channel_size = serializers.IntegerField(
        required=False, allow_null=True
    )
    subscriptions_shorts_channel_size = serializers.IntegerField(
        required=False, allow_null=True
    )

    def validate_auto_ignore_filter(self, value):
        """reject invalid title filters before saving channel settings"""
        if value:
            try:
                re.compile(value)
            except re.error as err:
                raise serializers.ValidationError(
                    f"Invalid regular expression: {err}"
                ) from err

        return value


class ChannelSerializer(serializers.Serializer):
    """serialize channel"""

    channel_id = serializers.CharField()
    channel_active = serializers.BooleanField()
    channel_banner_url = serializers.CharField(allow_null=True, required=False)
    channel_thumb_url = serializers.CharField(allow_null=True, required=False)
    channel_tvart_url = serializers.CharField(allow_null=True, required=False)
    channel_description = serializers.CharField(
        allow_null=True, required=False
    )
    channel_last_refresh = serializers.CharField()
    channel_name = serializers.CharField()
    channel_overwrites = ChannelOverwriteSerializer(required=False)
    channel_subscribed = serializers.BooleanField()
    channel_followed = serializers.BooleanField(required=False)
    channel_tags = serializers.ListField(
        child=serializers.CharField(), required=False
    )
    channel_tabs = serializers.ListField(
        child=serializers.ChoiceField(VideoTypeEnum.values_known())
    )
    _index = serializers.CharField(required=False)
    _score = serializers.IntegerField(required=False)


class ChannelListSerializer(serializers.Serializer):
    """serialize channel list"""

    data = ChannelSerializer(many=True)
    paginate = PaginationSerializer()


class ChannelListQuerySerializer(serializers.Serializer):
    """serialize list query"""

    filter = serializers.ChoiceField(
        choices=["subscribed", "unsubscribed"], required=False
    )
    followed = serializers.BooleanField(required=False)
    page = serializers.IntegerField(required=False)


class ChannelUpdateSerializer(ChannelPresetSerializer):
    """update channel"""

    channel_subscribed = serializers.BooleanField(required=False)
    channel_overwrites = ChannelOverwriteSerializer(required=False)


class ChannelAggBucketSerializer(serializers.Serializer):
    """serialize channel agg bucket"""

    value = serializers.IntegerField()
    value_str = serializers.CharField(required=False)


class ChannelAggSerializer(serializers.Serializer):
    """serialize channel aggregation"""

    total_items = ChannelAggBucketSerializer()
    total_size = ChannelAggBucketSerializer()
    total_duration = ChannelAggBucketSerializer()


class ChannelNavSerializer(serializers.Serializer):
    """serialize channel navigation"""

    has_pending = serializers.BooleanField()
    has_ignored = serializers.BooleanField()
    has_playlists = serializers.BooleanField()
    has_videos = serializers.BooleanField()
    has_streams = serializers.BooleanField()
    has_shorts = serializers.BooleanField()
    has_podcasts = serializers.BooleanField()


class ChannelSearchQuerySerializer(serializers.Serializer):
    """serialize query parameters for searching"""

    q = serializers.CharField()


class ChannelDiscoverItemSerializer(serializers.Serializer):
    """serialize the minimum shown for a channel not yet followed"""

    channel_id = serializers.CharField()
    channel_name = serializers.CharField()
    channel_thumb_url = serializers.CharField(allow_null=True, required=False)
    channel_followed = serializers.BooleanField()


class ChannelDiscoverListSerializer(serializers.Serializer):
    """serialize discover list"""

    data = ChannelDiscoverItemSerializer(many=True)
    paginate = PaginationSerializer()


class ChannelFollowSerializer(serializers.Serializer):
    """serialize follow state"""

    channel_id = serializers.CharField()
    channel_followed = serializers.BooleanField()


class ChannelFollowAllSerializer(serializers.Serializer):
    """serialize how many channels a follow of all covers"""

    count = serializers.IntegerField()


class ChannelSubscribeAllSerializer(serializers.Serializer):
    """serialize what a subscription to all covers; `with_window` counts
    the channels whose stored window deletes older videos again"""

    count = serializers.IntegerField()
    with_window = serializers.IntegerField()
    default_preset = serializers.ChoiceField(choices=PRESETS)


class ChannelRequestCreateSerializer(
    ValidateUnknownFieldsMixin, serializers.Serializer
):
    """serialize a request for a channel by address"""

    url = serializers.CharField(max_length=300)


class ChannelRequestDecisionSerializer(
    ValidateUnknownFieldsMixin, ChannelPresetSerializer
):
    """serialize an admin decision"""

    reason = serializers.CharField(
        max_length=500, required=False, allow_blank=True, default=""
    )


class ChannelRequestSerializer(serializers.Serializer):
    """serialize a request; `requested_by` and `requesters` are admin-only"""

    id = serializers.IntegerField()
    url = serializers.CharField()
    channel_id = serializers.CharField(allow_null=True)
    status = serializers.CharField()
    reason = serializers.CharField()
    created_at = serializers.DateTimeField()
    decided_at = serializers.DateTimeField(allow_null=True)
    requested_by = serializers.CharField(required=False)
    requesters = serializers.IntegerField(required=False)


class ChannelRequestListSerializer(serializers.Serializer):
    """serialize request list"""

    data = ChannelRequestSerializer(many=True)


class ChannelRequestResultSerializer(serializers.Serializer):
    """serialize the outcome of a new request"""

    result = serializers.ChoiceField(choices=["created", "merged", "indexed"])
    channel_id = serializers.CharField(allow_null=True)
    request = ChannelRequestSerializer(allow_null=True)
