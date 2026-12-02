"""all channel API views"""

from appsettings.src.config import AppConfig
from channel.models import Channel, ChannelFollow, ChannelRequest
from channel.serializers import (
    ChannelAggSerializer,
    ChannelDiscoverListSerializer,
    ChannelFollowAllSerializer,
    ChannelFollowSerializer,
    ChannelListQuerySerializer,
    ChannelListSerializer,
    ChannelNavSerializer,
    ChannelPresetSerializer,
    ChannelRequestCreateSerializer,
    ChannelRequestDecisionSerializer,
    ChannelRequestListSerializer,
    ChannelRequestResultSerializer,
    ChannelRequestSerializer,
    ChannelSearchQuerySerializer,
    ChannelSerializer,
    ChannelSubscribeAllSerializer,
    ChannelUpdateSerializer,
)
from channel.src.check_schedule import (
    describe_policy,
    effective_policy_expression,
    save_policy,
    validate_policy,
)
from channel.src.index import YoutubeChannel, channel_overwrites
from channel.src.nav import ChannelNav
from channel.src.presets import apply_default, apply_preset, default_preset
from channel.src.request import (
    TooManyRequests,
    create_request,
    decide,
    fulfil_requests,
)
from common.serializers import ErrorResponseSerializer
from common.src.domain import channel_data
from common.src.urlparser import Parser
from common.src.visibility import followed_ids
from common.views_base import AdminOnly, AdminWriteOnly, ApiBaseView
from django.db import transaction
from django.db.models import Count, Sum
from django.http import Http404
from django.shortcuts import get_object_or_404
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
)
from rest_framework.response import Response
from task.jobs import enqueue_task
from video.models import Video


def mark_followed(user, items):
    """add `channel_followed` for the current user to wire channels"""
    followed = set(
        ChannelFollow.objects.filter(
            account_id=user.pk,
            channel_id__in=[item["channel_id"] for item in items],
        ).values_list("channel_id", flat=True)
    )
    for item in items:
        item["channel_followed"] = item["channel_id"] in followed


class ChannelApiListView(ApiBaseView):
    """resolves to /api/channel/
    GET: returns list of channels
    POST: edit a list of channels
    """

    model = Channel
    to_data = staticmethod(channel_data)
    valid_filter = ["subscribed"]
    permission_classes = [AdminWriteOnly]

    def get_queryset(self):
        # every account browses all indexed channels; `followed` narrows to
        # the requester's own follows
        queryset = super().get_queryset()
        if getattr(self, "_followed", False):
            queryset = queryset.filter(pk__in=followed_ids(self.request.user))
        if getattr(self, "_filter", None) == "subscribed":
            queryset = queryset.filter(subscribed=True)
        elif getattr(self, "_filter", None) == "unsubscribed":
            queryset = queryset.filter(subscribed=False)
        return queryset.order_by("name", "pk")

    @extend_schema(
        responses={
            200: OpenApiResponse(ChannelListSerializer()),
        },
        parameters=[ChannelListQuerySerializer()],
    )
    def get(self, request):
        """get request"""
        serializer = ChannelListQuerySerializer(data=request.query_params)
        serializer.is_valid(raise_exception=True)
        validated_data = serializer.validated_data

        self._filter = validated_data.get("filter")
        self._followed = validated_data.get("followed", False)
        self.get_document_list(request)
        mark_followed(request.user, self.response["data"])
        serializer = ChannelListSerializer(self.response)

        return Response(serializer.data)

    def post(self, request):
        """subscribe/unsubscribe to list of channels"""
        data = request.data
        try:
            to_add = data["data"]
        except KeyError:
            message = "missing expected data key"
            print(message)
            return Response({"message": message}, status=400)

        preset = ChannelPresetSerializer(
            data={k: data[k] for k in ("preset", "keep_latest") if k in data}
        )
        preset.is_valid(raise_exception=True)
        pending = []
        for channel_item in to_add:
            channel_id = channel_item["channel_id"]
            if channel_item["channel_subscribed"]:
                pending.append(channel_id)
            else:
                self._unsubscribe(channel_id)

        if pending:
            url_str = " ".join(pending)
            enqueue_task(
                "subscribe_to",
                url_str,
                expected_type="channel",
                preset=preset.validated_data.get("preset"),
                keep_latest=preset.validated_data.get("keep_latest"),
                account_id=request.user.pk,
            )

        return Response(data)

    @staticmethod
    def _unsubscribe(channel_id: str):
        """unsubscribe"""
        print(f"[{channel_id}] unsubscribe from channel")
        YoutubeChannel(channel_id).change_subscribe(new_subscribe_state=False)


class ChannelApiView(ApiBaseView):
    """resolves to /api/channel/<channel_id>/
    GET: returns metadata dict of channel
    """

    model = Channel
    to_data = staticmethod(channel_data)
    permission_classes = [AdminWriteOnly]

    @extend_schema(
        responses={
            200: OpenApiResponse(ChannelSerializer()),
            404: OpenApiResponse(
                ErrorResponseSerializer(), description="Channel not found"
            ),
        }
    )
    def get(self, request, channel_id):
        # pylint: disable=unused-argument
        """get channel detail"""
        self.get_document(channel_id)
        if not self.response:
            error = ErrorResponseSerializer({"error": "channel not found"})
            return Response(error.data, status=404)

        mark_followed(request.user, [self.response])
        response_serializer = ChannelSerializer(self.response)
        return Response(response_serializer.data, status=self.status_code)

    @extend_schema(
        request=ChannelUpdateSerializer(),
        responses={
            200: OpenApiResponse(ChannelUpdateSerializer()),
            400: OpenApiResponse(
                ErrorResponseSerializer(), description="Bad request"
            ),
            404: OpenApiResponse(
                ErrorResponseSerializer(), description="Channel not found"
            ),
        },
    )
    def post(self, request, channel_id):
        """modify channel"""
        self.get_document(channel_id)
        if not self.response:
            error = ErrorResponseSerializer({"error": "channel not found"})
            return Response(error.data, status=404)

        serializer = ChannelUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        validated_data = serializer.validated_data

        subscribed = validated_data.get("channel_subscribed")
        preset = validated_data.get("preset")
        was_subscribed = self.response.get("channel_subscribed")
        overrides = self.response.get("channel_overwrites") or {}
        if subscribed is not None:
            YoutubeChannel(channel_id).change_subscribe(
                new_subscribe_state=subscribed
            )
        if subscribed and not was_subscribed:
            # the subscribing admin follows it; unfollowing stays possible
            ChannelFollow.objects.get_or_create(
                account_id=request.user.pk, channel_id=channel_id
            )
        # explicit preset: Configuration tab or subscribe menu; otherwise a
        # fresh subscription gets the global default
        if preset:
            apply_preset(
                channel_id,
                preset,
                validated_data.get("keep_latest"),
                AppConfig().config,
            )
        elif subscribed and not (was_subscribed or overrides):
            apply_default(channel_id, AppConfig().config)

        overwrites = validated_data.get("channel_overwrites")
        if overwrites:
            channel_overwrites(channel_id, overwrites)
            if overwrites.get("index_playlists"):
                enqueue_task("index_playlists", channel_id)

        return Response(serializer.data, status=200)

    @extend_schema(
        responses={
            204: OpenApiResponse(description="Channel deleted"),
            404: OpenApiResponse(
                ErrorResponseSerializer(), description="Channel not found"
            ),
        },
    )
    def delete(self, request, channel_id):
        # pylint: disable=unused-argument
        """delete channel"""
        try:
            YoutubeChannel(channel_id).delete_channel()
            return Response(status=204)
        except FileNotFoundError:
            pass

        error = ErrorResponseSerializer({"error": "channel not found"})
        return Response(error.data, status=404)


class ChannelCheckScheduleView(ApiBaseView):
    """Manage global channel checks or an individual override."""

    permission_classes = [AdminOnly]

    def get(self, request, channel_id=None):
        channel = (
            get_object_or_404(
                Channel.objects.annotate(
                    effective_check_policy=effective_policy_expression()
                ),
                pk=channel_id,
            )
            if channel_id
            else None
        )
        return Response(describe_policy(channel))

    def post(self, request, channel_id=None):
        try:
            value = (
                request.data.get("schedule")
                if hasattr(request.data, "get")
                else None
            )
            policy = validate_policy(value, channel=bool(channel_id))
        except ValueError as err:
            return Response({"error": str(err)}, status=400)
        try:
            save_policy(policy, channel_id)
        except Channel.DoesNotExist:
            raise Http404 from None
        return self.get(request, channel_id)


class ChannelAggsApiView(ApiBaseView):
    """resolves to /api/channel/<channel_id>/aggs/
    GET: get channel aggregations
    """

    @extend_schema(
        responses={
            200: OpenApiResponse(ChannelAggSerializer()),
        },
    )
    def get(self, request, channel_id):
        """get channel aggregations"""
        if not Channel.objects.filter(pk=channel_id).exists():
            raise Http404
        values = Video.objects.filter(channel_id=channel_id).aggregate(
            items=Count("id"), size=Sum("media_size"), duration=Sum("duration")
        )
        from common.src.helper import get_duration_str

        self.response = {
            "total_items": {"value": values["items"] or 0},
            "total_size": {"value": values["size"] or 0},
            "total_duration": {
                "value": values["duration"] or 0,
                "value_str": get_duration_str(values["duration"] or 0),
            },
        }
        serializer = ChannelAggSerializer(self.response)

        return Response(serializer.data)


class ChannelNavApiView(ApiBaseView):
    """resolves to /api/channel/<channel_id>/nav/
    GET: get channel nav
    """

    @extend_schema(
        responses={
            200: OpenApiResponse(ChannelNavSerializer()),
        },
    )
    def get(self, request, channel_id):
        """get navigation"""
        if not Channel.objects.filter(pk=channel_id).exists():
            raise Http404
        nav = ChannelNav(channel_id, request.user).get_nav()
        serializer = ChannelNavSerializer(nav)
        return Response(serializer.data)


class ChannelApiSearchView(ApiBaseView):
    model = Channel
    to_data = staticmethod(channel_data)
    """resolves to /api/channel/search/
    search for channel
    """

    @extend_schema(
        responses={
            200: OpenApiResponse(ChannelSerializer()),
            400: OpenApiResponse(description="Bad Request"),
            404: OpenApiResponse(
                ErrorResponseSerializer(), description="Channel not found"
            ),
        },
        parameters=[
            OpenApiParameter(
                name="q",
                description="Search query string",
                required=True,
                type=str,
            ),
        ],
    )
    def get(self, request):
        """search for local channel ID"""

        serializer = ChannelSearchQuerySerializer(data=request.query_params)
        serializer.is_valid(raise_exception=True)
        validated_data = serializer.validated_data

        query = validated_data.get("q")
        if not query:
            message = "missing expected q parameter"
            return Response({"message": message, "data": False}, status=400)

        try:
            parsed = Parser(query).parse()[0]
        except (ValueError, IndexError, AttributeError):
            error = ErrorResponseSerializer(
                {"error": f"channel not found: {query}"}
            )
            return Response(error.data, status=404)

        if not parsed["type"] == "channel":
            error = ErrorResponseSerializer({"error": "expected channel data"})
            return Response(error.data, status=400)

        self.get_document(parsed["url"])
        if not self.response:
            error = ErrorResponseSerializer(
                {"error": f"channel not found: {query}"}
            )
            return Response(error.data, status=404)

        mark_followed(request.user, [self.response])
        serializer = ChannelSerializer(self.response)

        return Response(serializer.data, status=self.status_code)


class ChannelDiscoverApiView(ApiBaseView):
    """resolves to /api/channel/discover/
    GET: every indexed channel, name and thumbnail only, with the caller's
    follow state. Deliberate exception to library scoping: users need to see
    unfollowed channels to follow them. Nothing else about them is exposed.
    """

    model = Channel
    to_data = staticmethod(channel_data)

    @extend_schema(
        responses={200: OpenApiResponse(ChannelDiscoverListSerializer())}
    )
    def get(self, request):
        """list all indexed channels"""
        self.get_document_list(request)
        items = self.response.get("data", [])
        mark_followed(request.user, items)
        self.response["data"] = [
            {
                "channel_id": item["channel_id"],
                "channel_name": item["channel_name"],
                "channel_thumb_url": item.get("channel_thumb_url"),
                "channel_followed": item["channel_followed"],
            }
            for item in items
        ]
        return Response(ChannelDiscoverListSerializer(self.response).data)


class ChannelFollowApiView(ApiBaseView):
    """resolves to /api/channel/<channel_id>/follow/
    POST: follow indexed channel, DELETE: unfollow. Idempotent. Only edits
    the caller's library; never subscribes or downloads.
    """

    @extend_schema(responses={200: OpenApiResponse(ChannelFollowSerializer())})
    def post(self, request, channel_id):
        """follow channel"""
        if not Channel.objects.filter(pk=channel_id).exists():
            raise Http404
        ChannelFollow.objects.get_or_create(
            account_id=request.user.pk, channel_id=channel_id
        )
        return self._respond(channel_id, True)

    @extend_schema(responses={200: OpenApiResponse(ChannelFollowSerializer())})
    def delete(self, request, channel_id):
        """unfollow channel"""
        ChannelFollow.objects.filter(
            account_id=request.user.pk, channel_id=channel_id
        ).delete()
        return self._respond(channel_id, False)

    @staticmethod
    def _respond(channel_id, followed):
        data = {"channel_id": channel_id, "channel_followed": followed}
        return Response(ChannelFollowSerializer(data).data)


class ChannelFollowAllApiView(ApiBaseView):
    """resolves to /api/channel/follow-all/
    GET: how many indexed channels the caller does not follow
    POST: follow them. Only edits the caller's library; never subscribes or
    downloads.
    """

    @extend_schema(
        responses={200: OpenApiResponse(ChannelFollowAllSerializer())}
    )
    def get(self, request):
        """count unfollowed channels"""
        return self._respond(self._unfollowed(request.user).count())

    @extend_schema(
        request=None,
        responses={200: OpenApiResponse(ChannelFollowAllSerializer())},
    )
    def post(self, request):
        """follow every indexed channel"""
        follows = [
            ChannelFollow(account_id=request.user.pk, channel_id=channel_id)
            for channel_id in self._unfollowed(request.user).values_list(
                "pk", flat=True
            )
        ]
        ChannelFollow.objects.bulk_create(follows, ignore_conflicts=True)
        return self._respond(len(follows))

    @staticmethod
    def _unfollowed(user):
        return Channel.objects.exclude(pk__in=followed_ids(user))

    @staticmethod
    def _respond(count):
        return Response(ChannelFollowAllSerializer({"count": count}).data)


class ChannelSubscribeAllApiView(ApiBaseView):
    """resolves to /api/channel/subscribe-all/
    GET: what a subscription to all covers
    POST: subscribe every unsubscribed channel that is not marked gone, with
    the global default preset. Takes no preset: a window for all of them
    would delete most of an imported library.
    """

    permission_classes = [AdminOnly]

    @extend_schema(
        responses={200: OpenApiResponse(ChannelSubscribeAllSerializer())}
    )
    def get(self, request):
        """count unsubscribed channels"""
        return Response(self._summary())

    @extend_schema(
        request=None,
        responses={200: OpenApiResponse(ChannelSubscribeAllSerializer())},
    )
    def post(self, request):
        """subscribe every unsubscribed channel"""
        summary = self._summary()
        channel_ids = list(self._unsubscribed().values_list("pk", flat=True))
        if channel_ids:
            enqueue_task(
                "subscribe_to",
                " ".join(channel_ids),
                expected_type="channel",
                account_id=request.user.pk,
            )
        return Response(summary)

    @staticmethod
    def _unsubscribed():
        return Channel.objects.filter(subscribed=False, active=True)

    def _summary(self):
        channels = self._unsubscribed()
        preset, _ = default_preset(AppConfig().config)
        return ChannelSubscribeAllSerializer(
            {
                "count": channels.count(),
                "with_window": channels.filter(
                    overrides__rolling_window_size__isnull=False
                ).count(),
                "default_preset": preset,
            }
        ).data


def request_wire(item, admin=False):
    """wire shape of a channel request"""
    data = {
        "id": item.pk,
        "url": item.url,
        "channel_id": item.channel_id,
        "status": item.status,
        "reason": item.reason,
        "created_at": item.created_at,
        "decided_at": item.decided_at,
    }
    if admin:
        data["requested_by"] = item.requested_by.name
        data["requesters"] = item.requesters.count()
    return data


class ChannelRequestApiView(ApiBaseView):
    """resolves to /api/channel/request/
    GET: the caller's own requests, newest first (never anyone else's)
    POST: ask admins to add a channel. Already indexed: no request, the
    caller follows it right away.
    """

    @extend_schema(
        responses={200: OpenApiResponse(ChannelRequestListSerializer())}
    )
    def get(self, request):
        """list own requests"""
        items = ChannelRequest.objects.filter(
            requesters=request.user
        ).order_by("-created_at", "-id")[:100]
        data = [request_wire(item) for item in items]
        return Response(ChannelRequestListSerializer({"data": data}).data)

    @extend_schema(
        request=ChannelRequestCreateSerializer(),
        responses={
            200: OpenApiResponse(ChannelRequestResultSerializer()),
            201: OpenApiResponse(ChannelRequestResultSerializer()),
            400: OpenApiResponse(
                ErrorResponseSerializer(), description="Not a channel address"
            ),
            429: OpenApiResponse(
                ErrorResponseSerializer(), description="Too many requests"
            ),
        },
    )
    def post(self, request):
        """request a channel"""
        serializer = ChannelRequestCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            kind, payload = create_request(
                request.user, serializer.validated_data["url"]
            )
        except ValueError as err:
            error = ErrorResponseSerializer({"error": str(err)})
            return Response(error.data, status=400)
        except TooManyRequests:
            error = ErrorResponseSerializer(
                {"error": "too many pending channel requests"}
            )
            return Response(error.data, status=429)

        if kind == "indexed":
            data = {"result": kind, "channel_id": payload, "request": None}
            return Response(ChannelRequestResultSerializer(data).data)

        data = {
            "result": kind,
            "channel_id": payload.channel_id,
            "request": request_wire(payload),
        }
        return Response(
            ChannelRequestResultSerializer(data).data,
            status=201 if kind == "created" else 200,
        )


class ChannelRequestPendingApiView(ApiBaseView):
    """resolves to /api/channel/request/pending/
    GET: admin only, every pending request
    """

    permission_classes = [AdminOnly]

    @extend_schema(
        responses={200: OpenApiResponse(ChannelRequestListSerializer())}
    )
    def get(self, request):
        """list pending requests"""
        items = (
            ChannelRequest.objects.filter(status=ChannelRequest.PENDING)
            .select_related("requested_by")
            .order_by("created_at", "id")[:500]
        )
        data = [request_wire(item, admin=True) for item in items]
        return Response(ChannelRequestListSerializer({"data": data}).data)


class ChannelRequestDecideApiView(ApiBaseView):
    """resolves to /api/channel/request/<id>/approve|reject/
    POST: admin only. Approve queues the same `subscribe_to` task as the
    admin's Subscribe action; every requester follows the channel as soon
    as it exists (see `fulfil_requests`).
    """

    permission_classes = [AdminOnly]
    approve = False

    @extend_schema(
        request=ChannelRequestDecisionSerializer(),
        responses={
            200: OpenApiResponse(ChannelRequestSerializer()),
            404: OpenApiResponse(
                ErrorResponseSerializer(), description="Request not found"
            ),
            409: OpenApiResponse(
                ErrorResponseSerializer(), description="Already decided"
            ),
        },
    )
    def post(self, request, request_id):
        """approve or reject"""
        serializer = ChannelRequestDecisionSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        with transaction.atomic():
            item = (
                ChannelRequest.objects.select_for_update()
                .select_related("requested_by")
                .filter(pk=request_id)
                .first()
            )
            if item is None:
                raise Http404
            if item.status != ChannelRequest.PENDING:
                error = ErrorResponseSerializer({"error": "already decided"})
                return Response(error.data, status=409)
            decide(
                item,
                request.user,
                self.approve,
                serializer.validated_data["reason"],
                serializer.validated_data.get("preset"),
                serializer.validated_data.get("keep_latest"),
            )
            if self.approve:
                enqueue_task(
                    "subscribe_to",
                    item.channel_id or item.url,
                    expected_type="channel",
                )
        if self.approve and item.channel_id:
            # already indexed meanwhile: followers need not wait for the task
            if Channel.objects.filter(pk=item.channel_id).exists():
                fulfil_requests(item.channel_id)
        return Response(
            ChannelRequestSerializer(request_wire(item, admin=True)).data
        )


class ChannelRequestApproveApiView(ChannelRequestDecideApiView):
    """approve a request"""

    approve = True


class ChannelRequestRejectApiView(ChannelRequestDecideApiView):
    """reject a request"""
