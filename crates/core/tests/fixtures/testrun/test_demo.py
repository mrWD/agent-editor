import unittest

import pytest

from app.calc import add, boom


def test_demo():
    assert add(1, 2) == 3


def test_fails():
    total = add(1, 2)
    assert total == 4, "sums are off"


async def test_async_skipped():
    pass


@pytest.mark.parametrize("a,b", [(1, 2), (2, 3)])
def test_each(a, b):
    assert add(a, b) == 3


def test_raises_deep():
    boom()


@pytest.mark.skip(reason="not now")
def test_skipped():
    pass


class TestGroup:
    def test_in_class(self):
        assert True

    def test_in_class_fails(self):
        assert [1, 2] == [1, 3]

    class TestInner:
        def test_nested(self):
            assert 1


class Old(unittest.TestCase):
    def test_old(self):
        self.assertEqual(1, 2)


@pytest.fixture
def broken():
    raise RuntimeError("fixture broke")


def test_setup_error(broken):
    pass
