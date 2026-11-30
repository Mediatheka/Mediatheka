"""all channel API urls"""

from channel import views
from django.urls import path

urlpatterns = [
    path(
        "",
        views.ChannelApiListView.as_view(),
        name="api-channel-list",
    ),
    path(
        "search/",
        views.ChannelApiSearchView.as_view(),
        name="api-channel-search",
    ),
    path(
        "discover/",
        views.ChannelDiscoverApiView.as_view(),
        name="api-channel-discover",
    ),
    path(
        "request/",
        views.ChannelRequestApiView.as_view(),
        name="api-channel-request",
    ),
    path(
        "request/pending/",
        views.ChannelRequestPendingApiView.as_view(),
        name="api-channel-request-pending",
    ),
    path(
        "request/<int:request_id>/approve/",
        views.ChannelRequestApproveApiView.as_view(),
        name="api-channel-request-approve",
    ),
    path(
        "request/<int:request_id>/reject/",
        views.ChannelRequestRejectApiView.as_view(),
        name="api-channel-request-reject",
    ),
    path(
        "<slug:channel_id>/follow/",
        views.ChannelFollowApiView.as_view(),
        name="api-channel-follow",
    ),
    path(
        "<slug:channel_id>/",
        views.ChannelApiView.as_view(),
        name="api-channel",
    ),
    path(
        "<slug:channel_id>/schedule/",
        views.ChannelCheckScheduleView.as_view(),
        name="api-channel-check-schedule",
    ),
    path(
        "<slug:channel_id>/aggs/",
        views.ChannelAggsApiView.as_view(),
        name="api-channel-aggs",
    ),
    path(
        "<slug:channel_id>/nav/",
        views.ChannelNavApiView.as_view(),
        name="api-channel-nav",
    ),
]
